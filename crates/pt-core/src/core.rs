//! Shared RPC core, fleet watcher, live subscriptions and sandbox ticket issuance.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt::Write as _;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::Duration;

use axum::http::Method;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use pt_bridge::{
    AckQuitProbeResponse, AckResponse, ArchiveRejectReason, ArchiveRiskSummary, ArchiveSessionResponse,
    ArchiveStopOutcome, ArchivedSessionEntry, ArtifactEntry, ArtifactSandboxTicket,
    ArtifactTicketTarget, BackgroundCurrentToolResponse, BootstrapSnapshot, BridgeEvent,
    BridgeRequest, CheckLocalPathResponse, ClearSessionNotificationsResponse,
    ConfigureSshHostsResponse,
    CreateOrResumeSessionResponse, DequeueNewestPromptResponse, DequeuedInputPayload,
    ExportSessionFormat, ExportSessionResponse, FsTarget, GoalControlAction, HideWindowResponse,
    HistoricalSessionEntry, HostConnectionState, HostSummary, InterrogativeKindTag,
    ListHistoricalSessionsResponse, ListProjectsResponse,
    McpControlAction, PartialClientPreferences, PickProjectFolderResponse,
    PreviewNotificationSoundResponse,
    ProjectCandidateEntry, PromptDisposition, ReloadDaemonResponse, RpcEnvelopeResult, RpcError,
    SandboxContentKind, SavedAckResponse, SearchSessionFilesResponse, SendPromptResponse,
    SessionActivitySummary, SessionAttachedState, SessionCatalogState, SessionErrorDomain,
    SessionEvidenceResponse, SessionHeaderState, SessionLifecycleState, SessionReloadPhase,
    SessionReloadStatus,
    SessionSearchEntry,
    SessionSearchEntryKind, SessionSummary, SessionViewSnapshot, ShowDesktopNotificationResponse,
    SnapshotReplaceReason, SshHostConfig, StoreRecoveryWarning, TerminalListResponse,
    UndoArchiveSessionResponse, UnsubscribeSessionResponse, UpdateStateSnapshot, UpdateStatus,
    WaitingInterrogativeSummary, WarmCacheStatus,
};
use pt_client::{
    classify_turn_outcome, now_ms,
    reload_status_from_error, reload_status_from_response, reload_status_reloading,
    reload_status_waiting_for_idle, scan_scratch_artifacts, start_subscription,
    summarize_systemic_failure, ActivityTransition, ClientError, DaemonClient, HistoryTail,
    PluginHttpResponse, SessionActivityMachine, SessionMetadata, SessionSubscriber,
    SessionSubscriberConfig, SubscriptionControlHandle, ZeroizingToken,
};
use pt_fleet::{
    expand_tilde_local, get_vcs_diff_in_workspace, get_vcs_status_in_workspace, host_fs_for_host,
    inspect_local_daemon_presence, vcs_file_lines_in_workspace, job_is_active, plural,
    query_live_archive_risk, resolve_polytoken_config_root, terminate_and_verify_daemon,
    ArchiveDecision, DiscoveredSession, FleetError, HostDaemonPresence, HostFsError,
    LocalHostProvider, LocalTunnel, SessionRecord, SshDiscoveredSession, SshHostProvider,
    SshRunner, SystemSshRunner,
};
use pt_wire::{
    DaemonEvent, InterrogativeType, PromptImagePart, PublicHistoryBodyV1, PublicHistoryItemV1,
    SessionStateSnapshot, SessionSyncSnapshotV1, SyncSummaryV1,
};
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::{broadcast, Mutex as AsyncMutex};
use tokio::task::{JoinHandle, JoinSet};

use crate::config_watch::{
    AutoReloadCoordinator, ConfigWatcherHandle, ConfigWatcherStatus, EpochVerifyResult,
    ManagedDaemonInstance, PendingReloadOrigin, QueuedClearOutcome, RetryOutcome,
    DEFAULT_CONFIG_WATCH_DEBOUNCE, DEFAULT_QUEUED_RELOAD_TIMEOUT,
};

use crate::evidence::merge_reopened_evidence;
use crate::prompt_history::{ensure_local_host, PromptHistoryStore};
use crate::pty::{PtyError, PtyManager};
use crate::sandbox::{self, FilePayload, LocalFilePolicy, SandboxState, TicketState, TicketTarget};
use crate::search::ConversationSearchIndex;
use crate::store::{materialize_bundled_skills, AsyncClientStore, SidebarMembershipStore};
use crate::stream_hub::StreamHub;
use crate::themes;
use crate::watcher::{FsWatcherManager, WatcherError};

/// Payload passed to the host-registered native desktop notification handler.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopNotificationRequest {
    pub title: String,
    pub subtitle: Option<String>,
    pub body: String,
    pub session_key: Option<String>,
    pub sound: Option<String>,
    pub require_interaction: bool,
}

pub type DesktopNotificationHandler =
    Arc<dyn Fn(DesktopNotificationRequest) -> bool + Send + Sync>;
pub type ClearSessionNotificationsHandler = Arc<dyn Fn(String) + Send + Sync>;
pub type PreviewNotificationSoundHandler = Arc<dyn Fn(String) -> bool + Send + Sync>;
pub type HideWindowHandler = Arc<dyn Fn() -> bool + Send + Sync>;
pub type BadgeCountHandler = Arc<dyn Fn(usize) -> bool + Send + Sync>;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuitProbeStart {
    /// Started a fresh (or re-armed acked) quit probe with `(probe_gen, sync_seq_before)`.
    Started { probe_gen: u64, sync_seq_before: u64 },
    /// A quit probe is already awaiting ack or a fallback dialog is open; coalesced
    /// without superseding or cancelling the active quit flow.
    Coalesced { probe_gen: u64 },
    /// Application is already committed to quitting.
    AlreadyQuitting,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuitFallbackChoice {
    QuitAnyway,
    Cancel,
    DialogUnavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuitFallbackOutcome {
    Skipped,
    Cancelled,
    ArmedForRepeatQuit,
    ConfirmedQuit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ActiveQuitProbe {
    gen: u64,
    sync_seq_before: u64,
    acked: bool,
}

#[derive(Debug, Default)]
struct QuitState {
    dirty_buffer_count: usize,
    dirty_buffer_sync_seq: u64,
    next_probe_gen: u64,
    active_probe: Option<ActiveQuitProbe>,
    is_quitting: bool,
    fallback_dialog_open: bool,
    unresponsive_quit_armed_until: Option<std::time::Instant>,
}

pub type ConfirmQuitHandler = Arc<dyn Fn() + Send + Sync>;
pub type SyncMenuAcceleratorsHandler =
    Arc<dyn Fn(u64, u64, std::collections::BTreeMap<String, String>) + Send + Sync>;
pub type GetUpdateStateHandler = Arc<dyn Fn() -> UpdateStateSnapshot + Send + Sync>;
pub type CheckForUpdateHandler =
    Arc<dyn Fn() -> Result<UpdateStateSnapshot, RpcError> + Send + Sync>;
pub type InstallUpdateHandler =
    Arc<dyn Fn() -> Result<UpdateStateSnapshot, RpcError> + Send + Sync>;
pub type CommitUpdateInstallHandler =
    Arc<dyn Fn() -> Result<UpdateStateSnapshot, RpcError> + Send + Sync>;
pub type AbortUpdateInstallHandler =
    Arc<dyn Fn(Option<String>) -> Result<UpdateStateSnapshot, RpcError> + Send + Sync>;

/// Default idle duration before an unviewed, truly idle local daemon is automatically stopped
/// without archiving (15 minutes).
pub const DEFAULT_IDLE_DAEMON_REAP_THRESHOLD: Duration = Duration::from_secs(15 * 60);

/// Default interval between periodic background auto-reap sweeps (60 seconds).
pub const DEFAULT_IDLE_DAEMON_REAP_INTERVAL: Duration = Duration::from_secs(60);

#[cfg(not(test))]
const DEFAULT_IDLE_DAEMON_REAP_VERIFY_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(test)]
const DEFAULT_IDLE_DAEMON_REAP_VERIFY_TIMEOUT: Duration = Duration::from_millis(600);
const DEFAULT_IDLE_DAEMON_REAP_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// Options controlling how [`Core`] locates state, data and the Polytoken binary.
#[derive(Clone)]
pub struct CoreOptions {
    pub app_mode: AppMode,
    pub state_dir_override: Option<PathBuf>,
    pub polytoken_data_dir_override: Option<PathBuf>,
    pub polytoken_config_dir_override: Option<PathBuf>,
    pub polytoken_bin_override: Option<PathBuf>,
    pub config_watch_debounce_override: Option<Duration>,
    pub config_reload_queued_timeout_override: Option<Duration>,
    /// Opt-in flag enabling background idle local daemon auto-reaping.
    ///
    /// Disabled by default (`false`) because Polytoken `v0.10.6` `POST /terminate` does not yet
    /// expose an atomic daemon-side terminate-if-idle precondition; enabling background reaping
    /// without a daemon-side precondition cannot eliminate cross-client TOCTOU races.
    pub idle_daemon_auto_reap_enabled: bool,
    pub idle_daemon_reap_threshold_override: Option<Duration>,
    pub idle_daemon_reap_interval_override: Option<Duration>,
    pub idle_daemon_reap_probe_timeout_override: Option<Duration>,
    pub on_desktop_notification: Option<DesktopNotificationHandler>,
    pub on_clear_session_notifications: Option<ClearSessionNotificationsHandler>,
    pub on_preview_notification_sound: Option<PreviewNotificationSoundHandler>,
    pub on_hide_window: Option<HideWindowHandler>,
    pub on_badge_count_change: Option<BadgeCountHandler>,
    pub on_confirm_quit: Option<ConfirmQuitHandler>,
    pub on_sync_menu_accelerators: Option<SyncMenuAcceleratorsHandler>,
    pub on_get_update_state: Option<GetUpdateStateHandler>,
    pub on_check_for_update: Option<CheckForUpdateHandler>,
    pub on_install_update: Option<InstallUpdateHandler>,
    pub on_commit_update_install: Option<CommitUpdateInstallHandler>,
    pub on_abort_update_install: Option<AbortUpdateInstallHandler>,
}

impl std::fmt::Debug for CoreOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CoreOptions")
            .field("app_mode", &self.app_mode)
            .field("state_dir_override", &self.state_dir_override)
            .field(
                "polytoken_data_dir_override",
                &self.polytoken_data_dir_override,
            )
            .field(
                "polytoken_config_dir_override",
                &self.polytoken_config_dir_override,
            )
            .field("polytoken_bin_override", &self.polytoken_bin_override)
            .field(
                "config_watch_debounce_override",
                &self.config_watch_debounce_override,
            )
            .field(
                "config_reload_queued_timeout_override",
                &self.config_reload_queued_timeout_override,
            )
            .field(
                "idle_daemon_auto_reap_enabled",
                &self.idle_daemon_auto_reap_enabled,
            )
            .field(
                "idle_daemon_reap_threshold_override",
                &self.idle_daemon_reap_threshold_override,
            )
            .field(
                "idle_daemon_reap_interval_override",
                &self.idle_daemon_reap_interval_override,
            )
            .field(
                "idle_daemon_reap_probe_timeout_override",
                &self.idle_daemon_reap_probe_timeout_override,
            )
            .field(
                "on_desktop_notification",
                &self.on_desktop_notification.is_some(),
            )
            .field(
                "on_clear_session_notifications",
                &self.on_clear_session_notifications.is_some(),
            )
            .field(
                "on_preview_notification_sound",
                &self.on_preview_notification_sound.is_some(),
            )
            .field("on_hide_window", &self.on_hide_window.is_some())
            .field("on_badge_count_change", &self.on_badge_count_change.is_some())
            .field("on_confirm_quit", &self.on_confirm_quit.is_some())
            .field(
                "on_sync_menu_accelerators",
                &self.on_sync_menu_accelerators.is_some(),
            )
            .field("on_get_update_state", &self.on_get_update_state.is_some())
            .field("on_check_for_update", &self.on_check_for_update.is_some())
            .field("on_install_update", &self.on_install_update.is_some())
            .field(
                "on_commit_update_install",
                &self.on_commit_update_install.is_some(),
            )
            .field(
                "on_abort_update_install",
                &self.on_abort_update_install.is_some(),
            )
            .finish()
    }
}

impl Default for CoreOptions {
    fn default() -> Self {
        Self {
            app_mode: AppMode::Desktop,
            state_dir_override: None,
            polytoken_data_dir_override: None,
            polytoken_config_dir_override: None,
            polytoken_bin_override: None,
            config_watch_debounce_override: None,
            config_reload_queued_timeout_override: None,
            idle_daemon_auto_reap_enabled: false,
            idle_daemon_reap_threshold_override: None,
            idle_daemon_reap_interval_override: None,
            idle_daemon_reap_probe_timeout_override: None,
            on_desktop_notification: None,
            on_clear_session_notifications: None,
            on_preview_notification_sound: None,
            on_hide_window: None,
            on_badge_count_change: None,
            on_confirm_quit: None,
            on_sync_menu_accelerators: None,
            on_get_update_state: None,
            on_check_for_update: None,
            on_install_update: None,
            on_commit_update_install: None,
            on_abort_update_install: None,
        }
    }
}

pub(crate) fn compute_attention_badge_count(sessions: &[SessionSummary]) -> usize {
    sessions
        .iter()
        .filter(|s| {
            s.activity.waiting_interrogative.is_some()
                || s.activity.unread_completion
                || s.activity.unread_error
        })
        .count()
}

trait SleepProcess: Send {
    fn stop(&mut self);
}

trait SleepSpawner: Send + Sync {
    fn spawn(&self, pid: u32) -> std::io::Result<Box<dyn SleepProcess>>;
}

#[cfg(target_os = "macos")]
struct CaffeinateProcess {
    child: std::process::Child,
}

#[cfg(target_os = "macos")]
impl SleepProcess for CaffeinateProcess {
    fn stop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct SystemSleepSpawner;

impl SleepSpawner for SystemSleepSpawner {
    #[cfg(target_os = "macos")]
    fn spawn(&self, pid: u32) -> std::io::Result<Box<dyn SleepProcess>> {
        let child = std::process::Command::new("/usr/bin/caffeinate")
            .args(["-i", "-w", &pid.to_string()])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()?;
        Ok(Box::new(CaffeinateProcess { child }))
    }

    #[cfg(not(target_os = "macos"))]
    fn spawn(&self, _pid: u32) -> std::io::Result<Box<dyn SleepProcess>> {
        struct NoopSleepProcess;
        impl SleepProcess for NoopSleepProcess {
            fn stop(&mut self) {}
        }
        Ok(Box::new(NoopSleepProcess))
    }
}

struct SleepInhibitor {
    spawner: Arc<dyn SleepSpawner>,
    child: Option<Box<dyn SleepProcess>>,
}

impl SleepInhibitor {
    fn new() -> Self {
        Self::with_spawner(Arc::new(SystemSleepSpawner))
    }

    fn with_spawner(spawner: Arc<dyn SleepSpawner>) -> Self {
        Self {
            spawner,
            child: None,
        }
    }

    fn sync(&mut self, prevent_sleep_pref: bool, any_turn_in_flight: bool) {
        let should_hold = prevent_sleep_pref && any_turn_in_flight;
        if should_hold {
            if self.child.is_none() {
                if let Ok(proc) = self.spawner.spawn(std::process::id()) {
                    self.child = Some(proc);
                }
            }
        } else {
            self.release();
        }
    }

    fn release(&mut self) {
        if let Some(mut proc) = self.child.take() {
            proc.stop();
        }
    }

    #[cfg(test)]
    fn is_active(&self) -> bool {
        self.child.is_some()
    }
}

impl Drop for SleepInhibitor {
    fn drop(&mut self) {
        self.release();
    }
}

pub use pt_bridge::AppMode;

pub struct Core {
    inner: Arc<Inner>,
    local_watcher: JoinHandle<()>,
    ssh_watcher: JoinHandle<()>,
    sandbox_task: JoinHandle<()>,
    auto_reload_task: JoinHandle<()>,
    auto_reap_task: JoinHandle<()>,
    ssh_prefs_task: JoinHandle<()>,
    _config_watcher: Option<ConfigWatcherHandle>,
}

impl Drop for Core {
    fn drop(&mut self) {
        self.local_watcher.abort();
        self.ssh_watcher.abort();
        self.sandbox_task.abort();
        self.auto_reload_task.abort();
        self.auto_reap_task.abort();
        self.ssh_prefs_task.abort();
        if let Ok(mut subscriptions) = self.inner.subscriptions.lock() {
            subscriptions.abort_all();
        }
        self.inner.pty.close_all();
        self.inner.watcher.stop_all();
        self.inner.release_sleep_inhibitor();
    }
}

impl Core {
    pub async fn new() -> anyhow::Result<Self> {
        Self::with_options(CoreOptions::default()).await
    }

    pub async fn with_options(options: CoreOptions) -> anyhow::Result<Self> {
        Self::with_ssh_runner(options, Arc::new(SystemSshRunner)).await
    }

    /// Create a core using a custom SSH runner (used by tests with mock hosts).
    pub async fn with_ssh_runner(
        options: CoreOptions,
        ssh_runner: Arc<dyn SshRunner>,
    ) -> anyhow::Result<Self> {
        let state_dir = options
            .state_dir_override
            .clone()
            .unwrap_or_else(default_state_dir);
        let config_dir = options.polytoken_config_dir_override.clone().or_else(|| {
            themes::default_polytoken_config_dir(options.polytoken_data_dir_override.as_deref())
        });
        let data_dir = options
            .polytoken_data_dir_override
            .clone()
            .unwrap_or_else(default_polytoken_data_dir);
        let polytoken_bin = options
            .polytoken_bin_override
            .clone()
            .or_else(|| {
                std::env::var_os("POLYTOKEN_BIN")
                    .filter(|v| !v.is_empty())
                    .map(PathBuf::from)
            })
            .unwrap_or_else(|| PathBuf::from(pt_fleet::DEFAULT_POLYTOKEN_BIN));
        let local = LocalHostProvider::new(&data_dir, &polytoken_bin)
            .with_data_dir_override(options.polytoken_data_dir_override.is_some())
            .with_config_dir_override(options.polytoken_config_dir_override.clone());
        let store = AsyncClientStore::load(state_dir.clone()).await?;
        // Resumed sessions retain this path even after the preference is turned off.
        if let Err(err) = materialize_bundled_skills(&state_dir) {
            eprintln!("pt-core: could not refresh bundled skills: {err:#}");
        }
        let membership = SidebarMembershipStore::load(&state_dir)?;
        let mut store_recovery_warnings = store.recovery_warnings().to_vec();
        store_recovery_warnings.extend(membership.recovery_warnings().iter().cloned());
        let initial_order = membership.snapshot().working_order.clone();
        let ssh_hosts = store.ssh_hosts();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        let sandbox_port = listener.local_addr()?.port();
        let (events, _) = broadcast::channel(4096);
        let streams = StreamHub::new();
        let pty = Arc::new(PtyManager::new(streams.clone()));
        let watcher = Arc::new(FsWatcherManager::new(streams.clone()));
        let search = Arc::new(ConversationSearchIndex::new(&state_dir, &data_dir));
        let prompt_history = PromptHistoryStore::from_core_dirs(
            options.polytoken_data_dir_override.as_deref(),
            options.polytoken_config_dir_override.as_deref(),
        );
        let resolved_watch_config = resolve_polytoken_config_root(
            options.polytoken_config_dir_override.as_deref(),
            options.polytoken_data_dir_override.as_deref(),
        );
        let initial_watcher_status = match &resolved_watch_config {
            Some(resolved) => {
                ConfigWatcherStatus::active(resolved.config_file.to_string_lossy().into_owned())
            }
            None => ConfigWatcherStatus::disabled(),
        };
        let config_watch_debounce = options
            .config_watch_debounce_override
            .unwrap_or(DEFAULT_CONFIG_WATCH_DEBOUNCE);
        let queued_reload_timeout = options
            .config_reload_queued_timeout_override
            .unwrap_or(DEFAULT_QUEUED_RELOAD_TIMEOUT);
        let (ssh_prefs_tx, ssh_prefs_rx) = tokio::sync::mpsc::unbounded_channel();
        let inner = Arc::new(Inner {
            app_mode: options.app_mode,
            state_dir,
            polytoken_data_dir: data_dir,
            polytoken_config_dir: config_dir,
            polytoken_bin,
            local,
            ssh_runner,
            store,
            membership: StdMutex::new(membership),
            store_recovery_warnings,
            events,
            streams,
            pty,
            watcher,
            search,
            prompt_history,
            fleet: AsyncMutex::new(FleetState {
                order: initial_order,
                sessions: HashMap::new(),
                next_runtime_gen: 0,
                runtime_generations: HashMap::new(),
                next_local_scan_gen: 0,
                committed_local_scan_gen: 0,
                next_ssh_scan_gen: 0,
                committed_ssh_scan_gen: 0,
                next_poll_gen: 0,
                applied_poll_gens: HashMap::new(),
                bg_trackers: HashMap::new(),
                stopping_sessions: HashMap::new(),
                reaping_sessions: HashMap::new(),
                archived_recent: Vec::new(),
                archived_runtimes: HashMap::new(),
                ssh_hosts,
                applied_ssh_prefs_gen: 0,
                hosts: vec![local_host_summary()],
            }),
            subscriptions: StdMutex::new(SubscriptionTable::default()),
            evidence_sync_errors: StdMutex::new(HashMap::new()),
            subagent_history_cache: StdMutex::new(SubagentHistoryCache::new()),
            #[cfg(test)]
            test_subscribe_before_connect: StdMutex::new(None),
            #[cfg(test)]
            test_subscribe_after_baseline: StdMutex::new(None),
            #[cfg(test)]
            test_subscribe_after_commit: StdMutex::new(None),
            #[cfg(test)]
            test_after_local_discovery_scan: StdMutex::new(None),
            #[cfg(test)]
            test_archive_before_post_commit: StdMutex::new(None),
            #[cfg(test)]
            test_archive_before_terminate: StdMutex::new(None),
            #[cfg(test)]
            test_archive_after_termination_claimed: StdMutex::new(None),
            #[cfg(test)]
            test_archive_after_presence_probe: StdMutex::new(None),
            #[cfg(test)]
            test_rewind_after_invalidate: StdMutex::new(None),
            #[cfg(test)]
            test_undo_after_termination_wait: StdMutex::new(None),
            #[cfg(test)]
            test_reap_before_reserve: StdMutex::new(None),
            #[cfg(test)]
            test_reap_after_reservation: StdMutex::new(None),
            #[cfg(test)]
            test_resume_after_reap_block: StdMutex::new(None),
            reload_states: StdMutex::new(HashMap::new()),
            reload_locks: StdMutex::new(HashMap::new()),
            auto_reload: AutoReloadCoordinator::new(initial_watcher_status),
            queued_reload_timeout,
            idle_daemon_auto_reap_enabled: options.idle_daemon_auto_reap_enabled,
            idle_daemon_reap_threshold: options
                .idle_daemon_reap_threshold_override
                .unwrap_or(DEFAULT_IDLE_DAEMON_REAP_THRESHOLD),
            idle_daemon_reap_interval: options
                .idle_daemon_reap_interval_override
                .unwrap_or(DEFAULT_IDLE_DAEMON_REAP_INTERVAL),
            idle_daemon_reap_probe_timeout: options
                .idle_daemon_reap_probe_timeout_override
                .unwrap_or(DEFAULT_IDLE_DAEMON_REAP_PROBE_TIMEOUT),
            reap_activity: StdMutex::new(HashMap::new()),
            reap_diagnostics: StdMutex::new(HashMap::new()),
            reap_blocked_sessions: StdMutex::new(HashMap::new()),
            sandbox: SandboxState::new(sandbox_port),
            external_url_opener: StdMutex::new(None),
            folder_picker_override: StdMutex::new(None),
            finder_opener_override: StdMutex::new(None),
            on_desktop_notification: options.on_desktop_notification,
            on_clear_session_notifications: options.on_clear_session_notifications,
            on_preview_notification_sound: options.on_preview_notification_sound,
            on_hide_window: options.on_hide_window,
            on_badge_count_change: options.on_badge_count_change,
            on_confirm_quit: options.on_confirm_quit,
            on_sync_menu_accelerators: options.on_sync_menu_accelerators,
            on_get_update_state: options.on_get_update_state,
            on_check_for_update: options.on_check_for_update,
            on_install_update: options.on_install_update,
            on_commit_update_install: options.on_commit_update_install,
            on_abort_update_install: options.on_abort_update_install,
            backend_incarnation_id: uuid::Uuid::new_v4().to_string(),
            next_client_epoch: AtomicU64::new(0),
            next_ssh_prefs_gen: AtomicU64::new(0),
            ssh_prefs_tx,
            menu_accel_sync_watermark: StdMutex::new((0, 0)),
            current_badge_count: AtomicUsize::new(0),
            quit_state: StdMutex::new(QuitState::default()),
            last_badge_count: StdMutex::new(None),
            sleep_inhibitor: StdMutex::new(SleepInhibitor::new()),
            external_launcher: StdMutex::new(None),
        });
        let config_watcher = if let Some(resolved) = resolved_watch_config {
            let weak_gen = Arc::downgrade(&inner);
            let weak_status = Arc::downgrade(&inner);
            let config_path_str = resolved.config_file.to_string_lossy().into_owned();
            match ConfigWatcherHandle::start(
                resolved.config_dir,
                resolved.config_file,
                config_watch_debounce,
                move |gen| {
                    if let Some(inner) = weak_gen.upgrade() {
                        inner.auto_reload.on_config_generation(gen);
                    }
                },
                move |status| {
                    if let Some(inner) = weak_status.upgrade() {
                        inner.auto_reload.set_watcher_status(status.clone());
                        inner.emit_event(BridgeEvent::ConfigWatcherStatus {
                            active: status.active,
                            config_path: status.config_path,
                            error: status.error,
                        });
                    }
                },
            ) {
                Ok(handle) => Some(handle),
                Err(err_msg) => {
                    let failed = ConfigWatcherStatus::failed(Some(config_path_str), err_msg);
                    inner.auto_reload.set_watcher_status(failed.clone());
                    inner.emit_event(BridgeEvent::ConfigWatcherStatus {
                        active: failed.active,
                        config_path: failed.config_path,
                        error: failed.error,
                    });
                    None
                }
            }
        } else {
            None
        };
        let sandbox_task = tokio::spawn(sandbox::serve(
            listener,
            sandbox::SandboxContext {
                tickets: inner.sandbox.tickets(),
                core: Arc::downgrade(&inner),
            },
        ));
        let _ = refresh_fleet(&inner, false).await;
        {
            let sessions = inner.fleet.lock().await.sessions_vec();
            inner.sync_desktop_state(&sessions);
        }
        let local_watcher = tokio::spawn(watch_local_fleet(Arc::downgrade(&inner)));
        let ssh_watcher = tokio::spawn(watch_ssh_fleet(Arc::downgrade(&inner)));
        let auto_reload_task = tokio::spawn(run_auto_reload_scheduler(Arc::downgrade(&inner)));
        let auto_reap_task = tokio::spawn(run_idle_daemon_reaper(Arc::downgrade(&inner)));
        let ssh_prefs_task = tokio::spawn(run_ssh_prefs_worker(Arc::downgrade(&inner), ssh_prefs_rx));
        Ok(Self {
            inner,
            local_watcher,
            ssh_watcher,
            sandbox_task,
            auto_reload_task,
            auto_reap_task,
            ssh_prefs_task,
            _config_watcher: config_watcher,
        })
    }

    pub fn config_watcher_status(&self) -> ConfigWatcherStatus {
        self.inner.auto_reload.watcher_status()
    }

    pub fn store_recovery_warnings(&self) -> &[StoreRecoveryWarning] {
        &self.inner.store_recovery_warnings
    }

    pub fn evidence_sync_error(&self, session_key: &str) -> Option<String> {
        self.inner
            .evidence_sync_errors
            .lock()
            .ok()
            .and_then(|errors| errors.get(session_key).cloned())
    }

    pub fn idle_reap_diagnostic(&self, session_key: &str) -> Option<String> {
        self.inner
            .reap_diagnostics
            .lock()
            .ok()
            .and_then(|diags| {
                diags
                    .get(session_key)
                    .and_then(ReapDiagnosticEntry::formatted_message)
            })
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Value> {
        self.inner.events.subscribe()
    }

    pub fn streams(&self) -> &StreamHub {
        &self.inner.streams
    }

    pub fn close_all_terminals(&self) -> usize {
        self.inner.pty.close_all()
    }

    pub fn terminal_pid(&self, terminal_id: &str) -> Option<u32> {
        self.inner.pty.pid(terminal_id)
    }

    pub fn set_terminal_env_overrides(&self, overrides: Vec<(String, String)>) {
        self.inner.pty.set_env_overrides(overrides);
    }

    pub fn sandbox_port(&self) -> u16 {
        self.inner.sandbox.port()
    }

    pub fn set_external_url_opener(&self, opener: PathBuf) {
        if let Ok(mut slot) = self.inner.external_url_opener.lock() {
            *slot = Some(opener);
        }
    }

    pub fn set_folder_picker_script(&self, script: PathBuf) {
        if let Ok(mut slot) = self.inner.folder_picker_override.lock() {
            *slot = Some(script);
        }
    }

    pub fn set_finder_opener(&self, opener: PathBuf) {
        if let Ok(mut slot) = self.inner.finder_opener_override.lock() {
            *slot = Some(opener);
        }
    }

    /// Returns the most recently computed attention badge count across fleet sessions.
    pub fn current_attention_badge_count(&self) -> usize {
        self.inner
            .current_badge_count
            .load(AtomicOrdering::SeqCst)
    }

    /// Re-attempts delivering the current attention badge count to `on_badge_count_change`
    /// (e.g., once the host main window has been created).
    pub fn sync_badge_count(&self) {
        self.inner
            .deliver_badge_count(self.current_attention_badge_count());
    }

    /// Routes a native desktop notification activation back to the UI for `session_key`.
    pub fn activate_notification(&self, session_key: impl Into<String>) {
        self.inner.emit_event(BridgeEvent::NotificationActivated {
            session_key: session_key.into(),
        });
    }

    /// Routes a native desktop menu bar action back to the UI.
    pub fn trigger_menu_action(&self, action: impl Into<String>) {
        self.trigger_menu_action_with_probe_gen(action, None);
    }

    /// Routes a native desktop menu bar action back to the UI, optionally
    /// attaching a quit probe generation.
    pub fn trigger_menu_action_with_probe_gen(
        &self,
        action: impl Into<String>,
        probe_gen: Option<u64>,
    ) {
        self.inner.emit_event(BridgeEvent::MenuAction {
            action: action.into(),
            probe_gen,
        });
    }

    /// Returns the number of dirty editor buffers currently reported by the UI.
    pub fn dirty_buffer_count(&self) -> usize {
        self.inner
            .quit_state
            .lock()
            .map(|s| s.dirty_buffer_count)
            .unwrap_or(0)
    }

    /// Monotonically incremented whenever the UI reports dirty-buffer state,
    /// acknowledges a quit probe, or confirms quit.
    pub fn dirty_buffer_sync_seq(&self) -> u64 {
        self.inner
            .quit_state
            .lock()
            .map(|s| s.dirty_buffer_sync_seq)
            .unwrap_or(0)
    }

    /// Returns whether the application has atomically committed to quitting.
    pub fn is_quitting(&self) -> bool {
        self.inner
            .quit_state
            .lock()
            .map(|s| s.is_quitting)
            .unwrap_or(false)
    }

    /// Marks the application as quitting under the unified `QuitState` lock.
    pub fn mark_quitting(&self) {
        if let Ok(mut state) = self.inner.quit_state.lock() {
            state.is_quitting = true;
            state.active_probe = None;
            state.unresponsive_quit_armed_until = None;
        }
    }

    /// Broadcasts an updater state change to all subscribed UI clients.
    pub fn emit_update_state_changed(&self, state: UpdateStateSnapshot) {
        self.inner
            .emit_event(BridgeEvent::UpdateStateChanged { state });
    }

    /// Returns whether a native quit fallback dialog is currently open.
    pub fn is_fallback_dialog_open(&self) -> bool {
        self.inner
            .quit_state
            .lock()
            .map(|s| s.fallback_dialog_open)
            .unwrap_or(false)
    }

    /// Starts or coalesces a native quit probe under the single `QuitState` mutex.
    ///
    /// - If already quitting, returns `AlreadyQuitting`.
    /// - If an unacknowledged probe is already in flight or a fallback dialog is open,
    ///   coalesces without cancelling/superseding the active probe.
    /// - If an acknowledged probe is already active (e.g. renderer is draining writes,
    ///   showing the quit modal, or cancelled the UI modal), re-arms with the SAME
    ///   `probe_gen` so any in-flight `confirm_quit(probe_gen)` is not invalidated.
    /// - Otherwise allocates a new monotonically increasing `probe_gen`.
    pub fn begin_quit_probe(&self) -> QuitProbeStart {
        let Ok(mut state) = self.inner.quit_state.lock() else {
            return QuitProbeStart::AlreadyQuitting;
        };
        if state.is_quitting {
            return QuitProbeStart::AlreadyQuitting;
        }
        if state.fallback_dialog_open {
            let probe_gen = state
                .active_probe
                .map(|p| p.gen)
                .unwrap_or(state.next_probe_gen);
            return QuitProbeStart::Coalesced { probe_gen };
        }
        let sync_seq_now = state.dirty_buffer_sync_seq;
        if let Some(ref mut probe) = state.active_probe {
            if !probe.acked {
                return QuitProbeStart::Coalesced {
                    probe_gen: probe.gen,
                };
            }
            probe.acked = false;
            probe.sync_seq_before = sync_seq_now;
            return QuitProbeStart::Started {
                probe_gen: probe.gen,
                sync_seq_before: probe.sync_seq_before,
            };
        }
        state.next_probe_gen += 1;
        let probe_gen = state.next_probe_gen;
        let sync_seq_before = state.dirty_buffer_sync_seq;
        state.active_probe = Some(ActiveQuitProbe {
            gen: probe_gen,
            sync_seq_before,
            acked: false,
        });
        QuitProbeStart::Started {
            probe_gen,
            sync_seq_before,
        }
    }

    /// Returns the latest allocated quit probe generation counter.
    pub fn quit_probe_gen(&self) -> u64 {
        self.inner
            .quit_state
            .lock()
            .map(|s| s.next_probe_gen)
            .unwrap_or(0)
    }

    /// Atomically checks whether the timed-out probe `(probe_gen, sync_seq_before)`
    /// should open a native fallback dialog, and if so marks `fallback_dialog_open = true`
    /// and returns `Some(dirty_buffer_count)`.
    pub fn try_enter_quit_fallback_dialog(
        &self,
        probe_gen: u64,
        sync_seq_before: u64,
    ) -> Option<usize> {
        let mut state = self.inner.quit_state.lock().ok()?;
        if state.dirty_buffer_sync_seq != sync_seq_before {
            state.unresponsive_quit_armed_until = None;
            if state.active_probe.is_some_and(|p| {
                p.gen == probe_gen && !p.acked && p.sync_seq_before == sync_seq_before
            }) {
                state.active_probe = None;
            }
            return None;
        }
        if state.is_quitting || state.fallback_dialog_open {
            return None;
        }
        let active = state.active_probe?;
        if active.gen != probe_gen || active.acked || active.sync_seq_before != sync_seq_before {
            return None;
        }
        state.fallback_dialog_open = true;
        Some(state.dirty_buffer_count)
    }

    /// Releases `fallback_dialog_open` if a fallback task exits abnormally before
    /// calling `resolve_quit_fallback_choice`.
    pub fn release_quit_fallback_dialog(&self) {
        if let Ok(mut state) = self.inner.quit_state.lock() {
            state.fallback_dialog_open = false;
        }
    }

    /// Atomically revalidates `(probe_gen, sync_seq_before)`, clears `fallback_dialog_open`,
    /// and applies the fallback dialog choice (including committing `is_quitting = true`
    /// or cancelling/arming) under the single `QuitState` mutex.
    pub fn resolve_quit_fallback_choice(
        &self,
        probe_gen: u64,
        sync_seq_before: u64,
        choice: QuitFallbackChoice,
        now: std::time::Instant,
        arm_window: std::time::Duration,
    ) -> QuitFallbackOutcome {
        let Ok(mut state) = self.inner.quit_state.lock() else {
            return QuitFallbackOutcome::Skipped;
        };
        state.fallback_dialog_open = false;
        if state.dirty_buffer_sync_seq != sync_seq_before {
            state.unresponsive_quit_armed_until = None;
            if state.active_probe.is_some_and(|p| {
                p.gen == probe_gen && !p.acked && p.sync_seq_before == sync_seq_before
            }) {
                state.active_probe = None;
            }
            return QuitFallbackOutcome::Skipped;
        }
        if state.is_quitting {
            return QuitFallbackOutcome::Skipped;
        }
        let Some(active) = state.active_probe else {
            return QuitFallbackOutcome::Skipped;
        };
        if active.gen != probe_gen || active.acked || active.sync_seq_before != sync_seq_before {
            return QuitFallbackOutcome::Skipped;
        }

        match choice {
            QuitFallbackChoice::QuitAnyway => {
                state.unresponsive_quit_armed_until = None;
                state.is_quitting = true;
                state.active_probe = None;
                QuitFallbackOutcome::ConfirmedQuit
            }
            QuitFallbackChoice::Cancel => {
                state.unresponsive_quit_armed_until = None;
                state.active_probe = None;
                state.next_probe_gen += 1;
                QuitFallbackOutcome::Cancelled
            }
            QuitFallbackChoice::DialogUnavailable => {
                if let Some(deadline) = state.unresponsive_quit_armed_until {
                    if now <= deadline {
                        state.unresponsive_quit_armed_until = None;
                        state.is_quitting = true;
                        state.active_probe = None;
                        return QuitFallbackOutcome::ConfirmedQuit;
                    }
                }
                state.unresponsive_quit_armed_until = Some(now + arm_window);
                state.active_probe = None;
                QuitFallbackOutcome::ArmedForRepeatQuit
            }
        }
    }

    /// Cancels `expected_probe_gen` if it is still the active probe, clearing the
    /// active probe and advancing `next_probe_gen` so any late `ack_quit_probe` or
    /// `confirm_quit` from that probe is rejected.
    pub fn cancel_quit_probe(&self, expected_probe_gen: u64) -> bool {
        let Ok(mut state) = self.inner.quit_state.lock() else {
            return false;
        };
        if !state.is_quitting && state.active_probe.is_some_and(|p| p.gen == expected_probe_gen) {
            state.active_probe = None;
            state.next_probe_gen += 1;
            state.unresponsive_quit_armed_until = None;
            true
        } else {
            false
        }
    }

    pub fn set_external_launcher(&self, launcher: ExternalLauncher) {
        if let Ok(mut slot) = self.inner.external_launcher.lock() {
            *slot = Some(launcher);
        }
    }

    pub async fn rpc(&self, req: Value) -> Value {
        let parsed: BridgeRequest = match serde_json::from_value(req) {
            Ok(req) => req,
            Err(error) => {
                return error_envelope(rpc_error(
                    "invalid_request",
                    format!("invalid bridge request: {error}"),
                ));
            }
        };
        match Box::pin(dispatch(&self.inner, parsed)).await {
            Ok(data) => ok_envelope(data),
            Err(error) => error_envelope(error),
        }
    }
}

const MAX_SUBAGENT_HISTORY_CACHE_ENTRIES: usize = 64;
const MAX_SUBAGENT_HISTORY_CACHE_BYTES: usize = 16 * 1024 * 1024;
const MAX_SUBAGENT_HISTORY_CACHE_ENTRY_BYTES: usize = 4 * 1024 * 1024;

struct SubagentHistoryCacheEntry {
    projector: pt_client::SubagentHistoryProjector,
    approx_bytes: usize,
    last_used: u64,
}

struct SubagentHistoryCache {
    entries: HashMap<(String, String), SubagentHistoryCacheEntry>,
    total_bytes: usize,
    seq: u64,
    max_entries: usize,
    max_total_bytes: usize,
    max_entry_bytes: usize,
}

impl SubagentHistoryCache {
    fn new() -> Self {
        Self::with_limits(
            MAX_SUBAGENT_HISTORY_CACHE_ENTRIES,
            MAX_SUBAGENT_HISTORY_CACHE_BYTES,
            MAX_SUBAGENT_HISTORY_CACHE_ENTRY_BYTES,
        )
    }

    fn with_limits(max_entries: usize, max_total_bytes: usize, max_entry_bytes: usize) -> Self {
        Self {
            entries: HashMap::new(),
            total_bytes: 0,
            seq: 0,
            max_entries,
            max_total_bytes,
            max_entry_bytes,
        }
    }

    fn next_touch(&mut self) -> u64 {
        self.seq = self.seq.saturating_add(1);
        self.seq
    }

    fn remove_entry(&mut self, key: &(String, String)) -> Option<SubagentHistoryCacheEntry> {
        let removed = self.entries.remove(key)?;
        self.total_bytes = self.total_bytes.saturating_sub(removed.approx_bytes);
        Some(removed)
    }

    fn evict_lru_for(&mut self, incoming_bytes: usize) {
        while !self.entries.is_empty()
            && (self.entries.len() >= self.max_entries
                || self.total_bytes.saturating_add(incoming_bytes) > self.max_total_bytes)
        {
            let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.remove_entry(&oldest_key);
        }
    }

    fn insert_if_within_budget(
        &mut self,
        key: (String, String),
        projector: pt_client::SubagentHistoryProjector,
        last_used: u64,
    ) {
        let approx_bytes = projector.approx_bytes();
        if self.max_entries == 0
            || approx_bytes > self.max_entry_bytes
            || approx_bytes > self.max_total_bytes
        {
            return;
        }
        self.evict_lru_for(approx_bytes);
        if self.entries.len() < self.max_entries
            && self.total_bytes.saturating_add(approx_bytes) <= self.max_total_bytes
        {
            self.total_bytes = self.total_bytes.saturating_add(approx_bytes);
            self.entries.insert(
                key,
                SubagentHistoryCacheEntry {
                    projector,
                    approx_bytes,
                    last_used,
                },
            );
        }
    }

    fn project_page(
        &mut self,
        key: (String, String),
        handle: &str,
        req_offset: u64,
        page_raw: &[Value],
        truncated: bool,
    ) -> pt_bridge::SubagentHistoryResponse {
        let touch = self.next_touch();
        if req_offset == 0 {
            self.remove_entry(&key);
            let mut projector = pt_client::SubagentHistoryProjector::new(handle);
            let response = projector.apply_page(page_raw, 0, truncated);
            self.insert_if_within_budget(key, projector, touch);
            return response;
        }

        let matches_next_offset = self
            .entries
            .get(&key)
            .is_some_and(|entry| entry.projector.next_offset() == req_offset);
        if matches_next_offset {
            if page_raw.is_empty() {
                let entry = self
                    .entries
                    .get_mut(&key)
                    .expect("entry checked present above");
                entry.last_used = touch;
                return entry.projector.unchanged_response(req_offset, truncated);
            }
            let mut entry = self
                .remove_entry(&key)
                .expect("entry checked present above");
            let response = entry.projector.apply_page(page_raw, req_offset, truncated);
            self.insert_if_within_budget(key, entry.projector, touch);
            return response;
        }

        pt_client::project_subagent_page(handle, page_raw, req_offset, truncated)
    }
}

#[derive(Debug, Clone, Copy)]
struct SessionReapTimestamps {
    last_viewed_at: std::time::Instant,
    last_busy_at: std::time::Instant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReapDiagnosticKind {
    Probe,
    UnconfirmedShutdown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ReapDiagnosticEntry {
    shutdown_warning: Option<String>,
    probe_diagnostic: Option<String>,
    daemon_sig: Option<String>,
    instance_token: u64,
}

impl ReapDiagnosticEntry {
    fn formatted_message(&self) -> Option<String> {
        match (&self.shutdown_warning, &self.probe_diagnostic) {
            (Some(shutdown), Some(probe)) => Some(format!("{shutdown}; {probe}")),
            (Some(shutdown), None) => Some(shutdown.clone()),
            (None, Some(probe)) => Some(probe.clone()),
            (None, None) => None,
        }
    }

    fn matches_instance(&self, daemon_sig: &Option<String>, instance_token: u64) -> bool {
        self.daemon_sig == *daemon_sig && self.instance_token == instance_token
    }

    fn is_empty(&self) -> bool {
        self.shutdown_warning.is_none() && self.probe_diagnostic.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ReapDiagnosticUpdate {
    previous_message: Option<String>,
    new_message: Option<String>,
}

fn is_activity_busy(activity: &SessionActivitySummary) -> bool {
    activity.turn_in_flight
        || activity.active_job_count > 0
        || activity.active_service_count > 0
        || activity.waiting_interrogative.is_some()
}

pub type ExternalLauncher = Arc<dyn Fn(&str, &[String]) -> Result<(), String> + Send + Sync>;

pub(crate) struct Inner {
    app_mode: AppMode,
    state_dir: PathBuf,
    polytoken_data_dir: PathBuf,
    polytoken_config_dir: Option<PathBuf>,
    polytoken_bin: PathBuf,
    local: LocalHostProvider,
    ssh_runner: Arc<dyn SshRunner>,
    store: AsyncClientStore,
    membership: StdMutex<SidebarMembershipStore>,
    store_recovery_warnings: Vec<StoreRecoveryWarning>,
    events: broadcast::Sender<Value>,
    streams: StreamHub,
    pty: Arc<PtyManager>,
    watcher: Arc<FsWatcherManager>,
    search: Arc<ConversationSearchIndex>,
    prompt_history: PromptHistoryStore,
    fleet: AsyncMutex<FleetState>,
    subscriptions: StdMutex<SubscriptionTable>,
    evidence_sync_errors: StdMutex<HashMap<String, String>>,
    subagent_history_cache: StdMutex<SubagentHistoryCache>,
    #[cfg(test)]
    test_subscribe_before_connect: StdMutex<Option<SubscribeBeforeConnectHook>>,
    #[cfg(test)]
    test_subscribe_after_baseline: StdMutex<Option<SubscribeTestHook>>,
    #[cfg(test)]
    test_subscribe_after_commit: StdMutex<Option<SubscribeTestHook>>,
    #[cfg(test)]
    test_after_local_discovery_scan: StdMutex<Option<AsyncUnitTestHook>>,
    #[cfg(test)]
    test_archive_before_post_commit: StdMutex<Option<AsyncKeyTestHook>>,
    #[cfg(test)]
    test_archive_before_terminate: StdMutex<Option<AsyncKeyTestHook>>,
    #[cfg(test)]
    test_archive_after_termination_claimed: StdMutex<Option<AsyncKeyTestHook>>,
    #[cfg(test)]
    test_archive_after_presence_probe: StdMutex<Option<AsyncKeyTestHook>>,
    #[cfg(test)]
    test_rewind_after_invalidate: StdMutex<Option<AsyncKeyTestHook>>,
    #[cfg(test)]
    test_undo_after_termination_wait: StdMutex<Option<AsyncKeyTestHook>>,
    #[cfg(test)]
    test_reap_before_reserve: StdMutex<Option<AsyncKeyTestHook>>,
    #[cfg(test)]
    test_reap_after_reservation: StdMutex<Option<AsyncKeyTestHook>>,
    #[cfg(test)]
    test_resume_after_reap_block: StdMutex<Option<AsyncKeyTestHook>>,
    reload_states: StdMutex<HashMap<String, SessionReloadStatus>>,
    reload_locks: StdMutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    auto_reload: AutoReloadCoordinator,
    queued_reload_timeout: Duration,
    idle_daemon_auto_reap_enabled: bool,
    idle_daemon_reap_threshold: Duration,
    idle_daemon_reap_interval: Duration,
    idle_daemon_reap_probe_timeout: Duration,
    reap_activity: StdMutex<HashMap<String, SessionReapTimestamps>>,
    reap_diagnostics: StdMutex<HashMap<String, ReapDiagnosticEntry>>,
    reap_blocked_sessions: StdMutex<HashMap<String, usize>>,
    sandbox: SandboxState,
    external_url_opener: StdMutex<Option<PathBuf>>,
    folder_picker_override: StdMutex<Option<PathBuf>>,
    finder_opener_override: StdMutex<Option<PathBuf>>,
    on_desktop_notification: Option<DesktopNotificationHandler>,
    on_clear_session_notifications: Option<ClearSessionNotificationsHandler>,
    on_preview_notification_sound: Option<PreviewNotificationSoundHandler>,
    on_hide_window: Option<HideWindowHandler>,
    on_badge_count_change: Option<BadgeCountHandler>,
    on_confirm_quit: Option<ConfirmQuitHandler>,
    on_sync_menu_accelerators: Option<SyncMenuAcceleratorsHandler>,
    on_get_update_state: Option<GetUpdateStateHandler>,
    on_check_for_update: Option<CheckForUpdateHandler>,
    on_install_update: Option<InstallUpdateHandler>,
    on_commit_update_install: Option<CommitUpdateInstallHandler>,
    on_abort_update_install: Option<AbortUpdateInstallHandler>,
    backend_incarnation_id: String,
    next_client_epoch: AtomicU64,
    next_ssh_prefs_gen: AtomicU64,
    ssh_prefs_tx: tokio::sync::mpsc::UnboundedSender<SshPrefsApplyRequest>,
    menu_accel_sync_watermark: StdMutex<(u64, u64)>,
    current_badge_count: AtomicUsize,
    quit_state: StdMutex<QuitState>,
    last_badge_count: StdMutex<Option<usize>>,
    sleep_inhibitor: StdMutex<SleepInhibitor>,
    external_launcher: StdMutex<Option<ExternalLauncher>>,
}

impl Inner {
    pub(crate) fn emit_event(&self, event: BridgeEvent) {
        if self.events.receiver_count() == 0 {
            return;
        }
        if let Ok(value) = serde_json::to_value(&event) {
            let _ = self.events.send(value);
        }
    }

    pub(crate) fn record_evidence_sync_error(&self, session_key: &str, message: String) {
        if let Ok(mut errors) = self.evidence_sync_errors.lock() {
            errors.insert(session_key.to_string(), message);
        }
    }

    pub(crate) fn clear_evidence_sync_error(&self, session_key: &str) {
        if let Ok(mut errors) = self.evidence_sync_errors.lock() {
            errors.remove(session_key);
        }
    }

    fn record_session_viewed(&self, session_key: &str) {
        let now = std::time::Instant::now();
        if let Ok(mut map) = self.reap_activity.lock() {
            map.entry(session_key.to_string())
                .and_modify(|ts| ts.last_viewed_at = now)
                .or_insert(SessionReapTimestamps {
                    last_viewed_at: now,
                    last_busy_at: now,
                });
        }
    }

    fn record_session_busy(&self, session_key: &str) {
        let now = std::time::Instant::now();
        if let Ok(mut map) = self.reap_activity.lock() {
            map.entry(session_key.to_string())
                .and_modify(|ts| ts.last_busy_at = now)
                .or_insert(SessionReapTimestamps {
                    last_viewed_at: now,
                    last_busy_at: now,
                });
        }
    }

    fn is_reap_blocked(&self, session_key: &str) -> bool {
        self.reap_blocked_sessions
            .lock()
            .map(|blocked| blocked.get(session_key).copied().unwrap_or(0) > 0)
            .unwrap_or(true)
    }

    fn ensure_live_reap_tracking(&self, session_key: &str, reset: bool) {
        let now = std::time::Instant::now();
        if let Ok(mut map) = self.reap_activity.lock() {
            if reset {
                map.insert(
                    session_key.to_string(),
                    SessionReapTimestamps {
                        last_viewed_at: now,
                        last_busy_at: now,
                    },
                );
            } else {
                map.entry(session_key.to_string())
                    .or_insert(SessionReapTimestamps {
                        last_viewed_at: now,
                        last_busy_at: now,
                    });
            }
        }
    }

    fn clear_reap_tracking(&self, session_key: &str) {
        if let Ok(mut map) = self.reap_activity.lock() {
            map.remove(session_key);
        }
    }

    fn record_reap_diagnostic(
        &self,
        session_key: &str,
        daemon_sig: &Option<String>,
        instance_token: u64,
        kind: ReapDiagnosticKind,
        detail: &str,
    ) -> Option<ReapDiagnosticUpdate> {
        let mut diags = self.reap_diagnostics.lock().ok()?;
        let (previous_message, new_message) = match diags.get_mut(session_key) {
            Some(existing) if existing.matches_instance(daemon_sig, instance_token) => {
                let previous = existing.formatted_message();
                match kind {
                    ReapDiagnosticKind::Probe => {
                        existing.probe_diagnostic = Some(detail.to_string());
                    }
                    ReapDiagnosticKind::UnconfirmedShutdown => {
                        existing.shutdown_warning = Some(detail.to_string());
                    }
                }
                let updated = existing.formatted_message();
                (previous, updated)
            }
            _ => {
                let entry = ReapDiagnosticEntry {
                    shutdown_warning: (kind == ReapDiagnosticKind::UnconfirmedShutdown)
                        .then(|| detail.to_string()),
                    probe_diagnostic: (kind == ReapDiagnosticKind::Probe)
                        .then(|| detail.to_string()),
                    daemon_sig: daemon_sig.clone(),
                    instance_token,
                };
                let updated = entry.formatted_message();
                diags.insert(session_key.to_string(), entry);
                (None, updated)
            }
        };
        Some(ReapDiagnosticUpdate {
            previous_message,
            new_message,
        })
    }

    fn clear_reap_probe_diagnostic(
        &self,
        session_key: &str,
        daemon_sig: &Option<String>,
        instance_token: u64,
    ) -> Option<ReapDiagnosticUpdate> {
        let mut diags = self.reap_diagnostics.lock().ok()?;
        let existing = diags.get_mut(session_key)?;
        if !existing.matches_instance(daemon_sig, instance_token)
            || existing.probe_diagnostic.is_none()
        {
            return None;
        }
        let previous_message = existing.formatted_message();
        existing.probe_diagnostic = None;
        let new_message = existing.formatted_message();
        if existing.is_empty() {
            diags.remove(session_key);
        }
        Some(ReapDiagnosticUpdate {
            previous_message,
            new_message,
        })
    }

    fn clear_reap_diagnostic(&self, session_key: &str) {
        if let Ok(mut diags) = self.reap_diagnostics.lock() {
            diags.remove(session_key);
        }
    }

    fn clear_reap_diagnostic_if_mismatched(
        &self,
        session_key: &str,
        daemon_sig: &Option<String>,
        instance_token: u64,
    ) {
        if let Ok(mut diags) = self.reap_diagnostics.lock() {
            if diags
                .get(session_key)
                .is_some_and(|entry| !entry.matches_instance(daemon_sig, instance_token))
            {
                diags.remove(session_key);
            }
        }
    }

    fn matching_reap_diagnostic_entry(
        &self,
        session_key: &str,
        daemon_sig: &Option<String>,
        instance_token: Option<u64>,
    ) -> Option<ReapDiagnosticEntry> {
        let token = instance_token?;
        self.reap_diagnostics.lock().ok().and_then(|diags| {
            diags
                .get(session_key)
                .filter(|entry| entry.matches_instance(daemon_sig, token))
                .cloned()
        })
    }

    pub(crate) fn get_reload_status(&self, session_key: &str) -> Option<SessionReloadStatus> {
        self.reload_states
            .lock()
            .ok()
            .and_then(|states| states.get(session_key).cloned())
    }

    pub(crate) fn reload_lock_for(&self, session_key: &str) -> Arc<AsyncMutex<()>> {
        let mut locks = self
            .reload_locks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        locks
            .entry(session_key.to_string())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    pub(crate) fn register_managed_local_daemon(
        &self,
        discovered: &DiscoveredSession,
        gen_before_launch: u64,
        initial_epoch: Option<String>,
    ) {
        if discovered.summary.host_id != "local"
            || discovered.summary.lifecycle != SessionLifecycleState::Live
            || discovered.summary.activity.discreet_error.is_some()
        {
            return;
        }
        let session_key = discovered.session_key();
        self.auto_reload.register_managed(
            session_key,
            discovered.session_id().to_string(),
            discovered.pid(),
            discovered.port(),
            initial_epoch,
            gen_before_launch,
        );
        self.ensure_live_reap_tracking(session_key, true);
        self.clear_reap_diagnostic(session_key);
    }

    fn clear_pending_reload_status_on_retire(&self, session_key: &str) {
        if matches!(
            self.get_reload_status(session_key).map(|s| s.phase),
            Some(SessionReloadPhase::Reloading | SessionReloadPhase::WaitingForIdle)
        ) {
            self.update_session_reload_status(session_key, None);
        }
    }

    pub(crate) fn retire_managed_local_daemon(&self, session_key: &str) {
        if self.auto_reload.retire_session(session_key) {
            self.clear_pending_reload_status_on_retire(session_key);
        }
        self.clear_reap_tracking(session_key);
    }

    pub(crate) fn retire_managed_local_daemon_if_token(
        &self,
        session_key: &str,
        expected_token: u64,
    ) {
        if self.auto_reload.retire_if_token(session_key, expected_token) {
            self.clear_pending_reload_status_on_retire(session_key);
            self.clear_reap_tracking(session_key);
        }
    }

    pub(crate) fn managed_local_instance(&self, session_key: &str) -> Option<ManagedDaemonInstance> {
        self.auto_reload.get_instance(session_key)
    }

    fn reconcile_managed_local_daemons(&self, fleet: &FleetState) {
        let retired = self.auto_reload.reconcile_with(|key, inst| {
            fleet.sessions.get(key).is_some_and(|rt| {
                rt.ssh_alias.is_none()
                    && rt.summary.lifecycle == SessionLifecycleState::Live
                    && rt.summary.session_id == inst.session_id
                    && rt.record.as_ref().and_then(|r| r.pid) == inst.pid
                    && rt.record.as_ref().and_then(|r| r.port) == inst.port
            })
        });
        for key in retired {
            self.clear_pending_reload_status_on_retire(&key);
        }
    }

    pub(crate) fn bind_or_verify_managed_epoch(
        &self,
        session_key: &str,
        expected_token: u64,
        epoch: &str,
    ) -> bool {
        match self
            .auto_reload
            .bind_or_verify_epoch(session_key, expected_token, epoch)
        {
            EpochVerifyResult::Matched => true,
            EpochVerifyResult::MismatchedAndRetired => {
                self.clear_pending_reload_status_on_retire(session_key);
                false
            }
            EpochVerifyResult::StaleOrAbsent => false,
        }
    }

    pub(crate) fn set_persisted_reload_status(
        &self,
        session_key: &str,
        status: Option<SessionReloadStatus>,
    ) {
        if let Ok(mut states) = self.reload_states.lock() {
            match status {
                Some(status) => {
                    states.insert(session_key.to_string(), status);
                }
                None => {
                    states.remove(session_key);
                }
            }
        }
    }

    pub(crate) fn update_session_reload_status(
        &self,
        session_key: &str,
        status: Option<SessionReloadStatus>,
    ) {
        self.set_persisted_reload_status(session_key, status.clone());
        let subscriber = self
            .subscriptions
            .lock()
            .ok()
            .and_then(|subs| subs.active_subscriber(session_key));
        if let Some(subscriber) = subscriber {
            if let Some(event) = subscriber.set_reload_status(status) {
                self.emit_event(event);
            }
        }
    }

    pub(crate) fn deliver_badge_count(&self, count: usize) {
        if let Some(handler) = &self.on_badge_count_change {
            let should_emit = match self.last_badge_count.lock() {
                Ok(last) => *last != Some(count),
                Err(_) => false,
            };
            if should_emit && handler(count) {
                if let Ok(mut last) = self.last_badge_count.lock() {
                    *last = Some(count);
                }
            }
        }
    }

    pub(crate) fn sync_desktop_state(&self, sessions: &[SessionSummary]) {
        let count = compute_attention_badge_count(sessions);
        self.current_badge_count
            .store(count, AtomicOrdering::SeqCst);
        self.deliver_badge_count(count);
        let prevent_sleep = self
            .store
            .snapshot()
            .preferences
            .prevent_sleep_while_running
            .unwrap_or(false);
        let any_turn_in_flight = sessions.iter().any(|s| s.activity.turn_in_flight);
        if let Ok(mut inhibitor) = self.sleep_inhibitor.lock() {
            inhibitor.sync(prevent_sleep, any_turn_in_flight);
        }
    }

    pub(crate) fn release_sleep_inhibitor(&self) {
        if let Ok(mut inhibitor) = self.sleep_inhibitor.lock() {
            inhibitor.release();
        }
    }

    pub(crate) async fn emit_sessions_updated(&self) {
        let (sessions, archived_recent) = {
            let fleet = self.fleet.lock().await;
            (fleet.sessions_vec(), fleet.archived_recent.clone())
        };
        self.sync_desktop_state(&sessions);
        self.emit_event(BridgeEvent::SessionsUpdated {
            sessions,
            archived_recent,
        });
    }

    pub(crate) async fn emit_hosts_updated(&self) {
        let hosts = self.fleet.lock().await.hosts.clone();
        self.emit_event(BridgeEvent::HostsUpdated { hosts });
    }
}

#[derive(Clone)]
struct SessionRuntime {
    summary: SessionSummary,
    session_dir: Option<PathBuf>,
    record: Option<SessionRecord>,
    token: Option<ZeroizingToken>,
    ssh_alias: Option<String>,
    artifacts: Vec<ArtifactEntry>,
    acknowledged_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SummaryFingerprint {
    daemon_epoch: String,
    cursor: String,
    activity_revision: Option<String>,
    title: Option<String>,
    busy: bool,
    attention: bool,
    history_total_items: u64,
}

impl SummaryFingerprint {
    fn from_wire(sum: &SyncSummaryV1) -> Self {
        Self {
            daemon_epoch: sum.daemon_epoch.clone(),
            cursor: sum.cursor.clone(),
            activity_revision: sum.activity_revision.clone(),
            title: sum.title.clone(),
            busy: sum.busy,
            attention: sum.attention,
            history_total_items: sum.history_total_items,
        }
    }
}

#[derive(Debug, Clone, Default)]
struct BackgroundTracker {
    last_user_prompt_at_ms: Option<u64>,
    initialized: bool,
    last_cursor: String,
    /// Daemon epoch associated with the tracker's history-derived state.
    last_daemon_epoch: Option<String>,
    history_offset: u64,
    /// Monotonic high-water count of processed items in the current epoch, preserved across
    /// partial scans and continuation invalidations so rewinds cannot slip past `last_raw_index`.
    processed_high_water_items: u64,
    last_raw_index: Option<u64>,
    /// Original `total_items` boundary captured on the first uninitialized baseline fetch,
    /// preserved across continuation invalidations until baseline acquisition finishes.
    initial_baseline_total_items: Option<u64>,
    history_tail_incomplete: bool,
    /// Server-signed continuation token for resuming an incomplete history scan across polls.
    history_next_page: Option<String>,
    /// Number of items already fetched within the active checkpoint scan (`history_next_page`).
    history_scan_offset: u64,
    /// Daemon epoch associated with the active checkpoint scan, used to invalidate on restart.
    history_scan_epoch: Option<String>,
    /// Original `total_items` of the active checkpoint scan, used to detect history rewinds.
    history_scan_total_items: Option<u64>,
    /// Compact per-index fingerprints of previously processed history items in the current
    /// epoch, used to detect same-epoch rewinds followed by equal- or greater-length
    /// replacement history.
    processed_item_fingerprints: BTreeMap<u64, u64>,
    activity: SessionActivityMachine,
    last_summary_fp: Option<SummaryFingerprint>,
}

impl BackgroundTracker {
    fn observe_history_time(
        &mut self,
        item: &pt_wire::PublicHistoryItemV1,
        active: &mut Option<u64>,
    ) {
        let emitted = item
            .emitted_at
            .as_deref()
            .and_then(pt_client::parse_rfc3339_ms);
        *active = (*active).max(emitted.and_then(|ts| u64::try_from(ts).ok()));
        if matches!(item.body, PublicHistoryBodyV1::UserMessage(_)) {
            let prompt = emitted.or_else(|| {
                item.prompt_id
                    .as_deref()
                    .and_then(pt_client::parse_uuid_v7_ms)
            });
            self.last_user_prompt_at_ms = self
                .last_user_prompt_at_ms
                .max(prompt.and_then(|ts| u64::try_from(ts).ok()));
        }
    }

    fn processed_boundary_items(&self) -> u64 {
        let raw_water = self
            .last_raw_index
            .map_or(0, |idx| idx.saturating_add(1));
        self.history_offset
            .max(self.processed_high_water_items)
            .max(raw_water)
    }

    fn rewind_boundary_items(&self) -> u64 {
        let processed = self.processed_boundary_items();
        if self.initialized {
            processed
        } else {
            processed.max(self.initial_baseline_total_items.unwrap_or(0))
        }
    }

    #[cfg(test)]
    fn history_high_water_items(&self) -> u64 {
        self.processed_boundary_items()
            .max(self.history_scan_offset)
            .max(self.history_scan_total_items.unwrap_or(0))
            .max(self.initial_baseline_total_items.unwrap_or(0))
    }

    fn record_processed_high_water(&mut self, offset: u64, last_raw_index: Option<u64>) {
        let raw_water = last_raw_index.map_or(0, |idx| idx.saturating_add(1));
        self.processed_high_water_items = self
            .processed_high_water_items
            .max(offset)
            .max(raw_water);
    }

    fn record_item_fingerprint(&mut self, item: &PublicHistoryItemV1) {
        self.processed_item_fingerprints
            .insert(item.raw_index, pt_client::history_item_fingerprint(item));
    }

    fn first_prefix_mismatch_index<'a>(
        &self,
        items: impl IntoIterator<Item = &'a PublicHistoryItemV1>,
    ) -> Option<u64> {
        if self.processed_item_fingerprints.is_empty() {
            return None;
        }
        let mut earliest_mismatch: Option<u64> = None;
        for item in items {
            if let Some(&expected_fp) = self.processed_item_fingerprints.get(&item.raw_index) {
                if pt_client::history_item_fingerprint(item) != expected_fp {
                    earliest_mismatch = Some(
                        earliest_mismatch.map_or(item.raw_index, |cur| cur.min(item.raw_index)),
                    );
                }
            }
        }
        earliest_mismatch
    }

    fn clear_history_continuation(&mut self) {
        self.history_next_page = None;
        self.history_scan_offset = 0;
        self.history_scan_epoch = None;
        self.history_scan_total_items = None;
    }

    fn reset_history_progress(&mut self) {
        self.initialized = false;
        self.last_cursor.clear();
        self.last_daemon_epoch = None;
        self.history_offset = 0;
        self.processed_high_water_items = 0;
        self.last_raw_index = None;
        self.initial_baseline_total_items = None;
        self.history_tail_incomplete = false;
        self.clear_history_continuation();
        self.processed_item_fingerprints.clear();
        self.last_summary_fp = None;
        self.activity = SessionActivityMachine::new();
    }
}

struct SshPrefsApplyRequest {
    preferences: PartialClientPreferences,
    ssh_hosts: Vec<SshHostConfig>,
    sync_desktop: bool,
    reply: tokio::sync::oneshot::Sender<Result<Vec<HostSummary>, RpcError>>,
}

struct StoppingArchive {
    undo_token: String,
    daemon_sig: Option<String>,
    termination_claimed: bool,
    resolution_tx: tokio::sync::watch::Sender<bool>,
}

struct TerminationResolutionGuard {
    tx: Option<tokio::sync::watch::Sender<bool>>,
}

impl TerminationResolutionGuard {
    fn new(tx: tokio::sync::watch::Sender<bool>) -> Self {
        Self { tx: Some(tx) }
    }

    fn resolve(&mut self) {
        if let Some(tx) = self.tx.take() {
            let _ = tx.send_replace(true);
        }
    }
}

impl Drop for TerminationResolutionGuard {
    fn drop(&mut self) {
        self.resolve();
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SessionIdentity {
    runtime_gen: u64,
    daemon_sig: Option<String>,
}

struct FleetState {
    order: Vec<String>,
    sessions: HashMap<String, SessionRuntime>,
    next_runtime_gen: u64,
    runtime_generations: HashMap<String, u64>,
    next_local_scan_gen: u64,
    committed_local_scan_gen: u64,
    next_ssh_scan_gen: u64,
    committed_ssh_scan_gen: u64,
    next_poll_gen: u64,
    applied_poll_gens: HashMap<String, u64>,
    bg_trackers: HashMap<String, BackgroundTracker>,
    /// Sessions whose archive was accepted optimistically and whose daemon shutdown is
    /// still being verified in the background, mapped to the archive operation that owns
    /// the shutdown. Fleet discovery must not resurrect them.
    stopping_sessions: HashMap<String, StoppingArchive>,
    /// Sessions currently being gracefully stopped by the idle local daemon auto-reaper.
    /// Maps `session_key` to a watch sender resolved (`true`) when the reap attempt finishes
    /// (or is cancelled). Local subscribe/resume/archive operations await resolution before
    /// reading post-reap state so they never race an in-flight `/terminate`.
    reaping_sessions: HashMap<String, tokio::sync::watch::Sender<bool>>,
    archived_recent: Vec<ArchivedSessionEntry>,
    archived_runtimes: HashMap<String, SessionRuntime>,
    ssh_hosts: Vec<SshHostConfig>,
    applied_ssh_prefs_gen: u64,
    hosts: Vec<HostSummary>,
}

impl FleetState {
    fn sessions_vec(&self) -> Vec<SessionSummary> {
        self.order
            .iter()
            .filter_map(|key| {
                self.sessions
                    .get(key)
                    .map(|runtime| runtime.summary.clone())
            })
            .collect()
    }

    fn insert_session(&mut self, key: String, runtime: SessionRuntime) {
        self.next_runtime_gen = self.next_runtime_gen.wrapping_add(1).max(1);
        let gen = self.next_runtime_gen;
        if !self.order.contains(&key) {
            self.order.push(key.clone());
        }
        self.runtime_generations.insert(key.clone(), gen);
        self.sessions.insert(key, runtime);
    }

    fn bump_runtime_gen(&mut self, key: &str) {
        self.next_runtime_gen = self.next_runtime_gen.wrapping_add(1).max(1);
        let gen = self.next_runtime_gen;
        self.runtime_generations.insert(key.to_string(), gen);
    }

    /// Update or insert a session runtime, returning `(key, new_identity)` when an existing
    /// session's daemon signature changed so any active or intended subscription is reconciled
    /// through the single shared invalidation path.
    fn upsert_session_checking_identity(
        &mut self,
        key: String,
        mut runtime: SessionRuntime,
        merge_existing: bool,
    ) -> Option<(String, SessionIdentity)> {
        let previous = self.sessions.get(&key);
        let old_sig = previous.and_then(daemon_signature);
        if let Some(old) = previous {
            runtime.summary.last_user_prompt_at_ms = runtime
                .summary
                .last_user_prompt_at_ms
                .max(old.summary.last_user_prompt_at_ms);
        }
        let old_lifecycle = previous.map(|rt| rt.summary.lifecycle);
        let new_sig = daemon_signature(&runtime);
        let new_lifecycle = runtime.summary.lifecycle;
        let had_existing = previous.is_some();
        let identity_changed = old_sig != new_sig || old_lifecycle != Some(new_lifecycle);
        if merge_existing && had_existing {
            if let Some(existing) = self.sessions.get_mut(&key) {
                merge_runtime(existing, runtime);
            }
            if identity_changed {
                self.bg_trackers.remove(&key);
                self.bump_runtime_gen(&key);
                return self
                    .session_identity(&key)
                    .map(|identity| (key, identity));
            }
            None
        } else if had_existing && !identity_changed {
            // Same daemon identity & lifecycle: replace runtime in place while preserving
            // `runtime_gen` so in-flight reconciliation or auto-resubscribe retries targeting
            // this daemon continue cleanly instead of discarding their work.
            if !self.order.contains(&key) {
                self.order.push(key.clone());
            }
            self.sessions.insert(key, runtime);
            None
        } else {
            if old_sig != new_sig {
                self.bg_trackers.remove(&key);
            }
            self.insert_session(key.clone(), runtime);
            if had_existing && identity_changed {
                self.session_identity(&key)
                    .map(|identity| (key, identity))
            } else {
                None
            }
        }
    }

    fn next_poll_gen(&mut self) -> u64 {
        self.next_poll_gen = self.next_poll_gen.wrapping_add(1).max(1);
        self.next_poll_gen
    }

    fn session_identity(&self, key: &str) -> Option<SessionIdentity> {
        let rt = self.sessions.get(key)?;
        Some(SessionIdentity {
            runtime_gen: self.runtime_generations.get(key).copied().unwrap_or(0),
            daemon_sig: daemon_signature(rt),
        })
    }

    fn begin_local_scan(&mut self) -> (u64, HashMap<String, SessionIdentity>) {
        self.next_local_scan_gen = self.next_local_scan_gen.wrapping_add(1).max(1);
        let scan_gen = self.next_local_scan_gen;
        let eligible = self
            .sessions
            .iter()
            .filter(|(_, rt)| rt.ssh_alias.is_none())
            .filter_map(|(key, _)| Some((key.clone(), self.session_identity(key)?)))
            .collect();
        (scan_gen, eligible)
    }

    fn begin_ssh_scan(&mut self) -> (u64, HashMap<String, SessionIdentity>) {
        self.next_ssh_scan_gen = self.next_ssh_scan_gen.wrapping_add(1).max(1);
        let scan_gen = self.next_ssh_scan_gen;
        let eligible = self
            .sessions
            .iter()
            .filter(|(_, rt)| rt.ssh_alias.is_some())
            .filter_map(|(key, _)| Some((key.clone(), self.session_identity(key)?)))
            .collect();
        (scan_gen, eligible)
    }

    fn remove_session(&mut self, key: &str) {
        self.sessions.remove(key);
        self.runtime_generations.remove(key);
        self.applied_poll_gens.remove(key);
        self.bg_trackers.remove(key);
        self.order.retain(|existing| existing != key);
    }

    fn stopping_owned_by(&self, key: &str, undo_token: &str) -> bool {
        self.stopping_sessions
            .get(key)
            .is_some_and(|stopping| stopping.undo_token == undo_token)
    }

    fn clear_stopping_if_owned(&mut self, key: &str, undo_token: &str) {
        if self.stopping_owned_by(key, undo_token) {
            self.stopping_sessions.remove(key);
        }
    }

    fn active_reap_waiter(&mut self, key: &str) -> Option<tokio::sync::watch::Receiver<bool>> {
        let rx = self.reaping_sessions.get(key).map(|tx| tx.subscribe())?;
        if *rx.borrow() {
            self.reaping_sessions.remove(key);
            None
        } else {
            Some(rx)
        }
    }

    fn is_session_reaping(&self, key: &str) -> bool {
        self.reaping_sessions
            .get(key)
            .is_some_and(|tx| !*tx.borrow())
    }

    fn remove_session_and_archive(
        &mut self,
        session_key: &str,
        archived: ArchivedSessionEntry,
        undo_token: String,
        runtime: SessionRuntime,
        stopping: bool,
    ) {
        let removed = self.sessions.remove(session_key);
        self.runtime_generations.remove(session_key);
        self.applied_poll_gens.remove(session_key);
        self.bg_trackers.remove(session_key);
        self.order.retain(|key| key != session_key);
        if stopping {
            let daemon_sig = daemon_signature(removed.as_ref().unwrap_or(&runtime));
            let (resolution_tx, _) = tokio::sync::watch::channel(false);
            self.stopping_sessions.insert(
                session_key.to_string(),
                StoppingArchive {
                    undo_token: undo_token.clone(),
                    daemon_sig,
                    termination_claimed: false,
                    resolution_tx,
                },
            );
        }
        self.archived_recent.insert(0, archived);
        self.archived_runtimes
            .insert(undo_token, removed.unwrap_or(runtime));
    }

    fn purge_archived_recent_for_key(&mut self, key: &str) {
        let mut archived_tokens = Vec::new();
        self.archived_recent.retain(|entry| {
            if entry.session_key == key {
                archived_tokens.push(entry.undo_token.clone());
                false
            } else {
                true
            }
        });
        for token in archived_tokens {
            self.archived_runtimes.remove(&token);
        }
    }
}

struct SubscriptionEntry {
    subscriber: SessionSubscriber,
    control: Option<SubscriptionControlHandle>,
    task: JoinHandle<()>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct ClientSubscriptionOwner {
    client_epoch: u64,
    generation: u64,
}

impl ClientSubscriptionOwner {
    fn from_optional(client_epoch: Option<u64>, generation: Option<u64>) -> Option<Self> {
        match (client_epoch, generation) {
            (Some(client_epoch), Some(generation)) => Some(Self {
                client_epoch,
                generation,
            }),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ClientOwnershipState {
    Acquired,
    Released,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ClientOwnershipRecord {
    owner: ClientSubscriptionOwner,
    state: ClientOwnershipState,
}

enum AcquireOutcome {
    Stale,
    Reuse(SessionSubscriber),
    Start {
        gen: u64,
        prev_entry: Option<SubscriptionEntry>,
    },
}

enum ReleaseOutcome {
    Stale,
    Released(Option<SubscriptionEntry>),
}

enum SubscriptionSlot {
    Starting {
        gen: u64,
    },
    Active {
        gen: u64,
        entry: SubscriptionEntry,
        ready: bool,
    },
}

#[derive(Default)]
struct SubscriptionTable {
    next_gen: u64,
    generations: HashMap<String, u64>,
    slots: HashMap<String, SubscriptionSlot>,
    client_owners: HashMap<String, ClientOwnershipRecord>,
    /// Sessions the client currently intends to stay subscribed to, tracked independently of
    /// active/starting slots so transient resubscription failures can retry while respecting
    /// explicit unsubscribes and unconditional shutdowns.
    subscription_intent: HashSet<String>,
}

impl SubscriptionTable {
    fn bump_gen(&mut self, session_key: &str) -> u64 {
        self.next_gen = self.next_gen.wrapping_add(1).max(1);
        let gen = self.next_gen;
        self.generations.insert(session_key.to_string(), gen);
        gen
    }

    fn is_acquire_stale(
        &self,
        session_key: &str,
        owner: Option<ClientSubscriptionOwner>,
    ) -> bool {
        let Some(incoming) = owner else {
            return self.client_owners.contains_key(session_key);
        };
        self.client_owners.get(session_key).is_some_and(|rec| {
            incoming < rec.owner
                || (incoming == rec.owner && rec.state == ClientOwnershipState::Released)
        })
    }

    fn is_client_released(&self, session_key: &str) -> bool {
        self.client_owners
            .get(session_key)
            .is_some_and(|rec| rec.state == ClientOwnershipState::Released)
    }

    fn has_subscription_intent(&self, session_key: &str) -> bool {
        self.subscription_intent.contains(session_key) && !self.is_client_released(session_key)
    }

    fn accept_stopped_acquire(
        &mut self,
        session_key: &str,
        owner: Option<ClientSubscriptionOwner>,
    ) -> bool {
        if self.is_acquire_stale(session_key, owner) {
            return false;
        }
        if let Some(incoming) = owner {
            self.client_owners.insert(
                session_key.to_string(),
                ClientOwnershipRecord {
                    owner: incoming,
                    state: ClientOwnershipState::Acquired,
                },
            );
        }
        self.subscription_intent.insert(session_key.to_string());
        true
    }

    fn acquire_for_owner(
        &mut self,
        session_key: &str,
        owner: Option<ClientSubscriptionOwner>,
    ) -> AcquireOutcome {
        if self.is_acquire_stale(session_key, owner) {
            return AcquireOutcome::Stale;
        }
        if let Some(incoming) = owner {
            self.client_owners.insert(
                session_key.to_string(),
                ClientOwnershipRecord {
                    owner: incoming,
                    state: ClientOwnershipState::Acquired,
                },
            );
        }
        self.subscription_intent.insert(session_key.to_string());
        if let Some(sub) = self.active_subscriber(session_key) {
            return AcquireOutcome::Reuse(sub);
        }
        let (gen, prev_entry) = self.claim_start(session_key);
        AcquireOutcome::Start { gen, prev_entry }
    }

    fn release_for_owner(
        &mut self,
        session_key: &str,
        owner: Option<ClientSubscriptionOwner>,
    ) -> ReleaseOutcome {
        if let Some(incoming) = owner {
            if self.client_owners.get(session_key).is_some_and(|rec| {
                incoming < rec.owner
                    || (incoming == rec.owner && rec.state == ClientOwnershipState::Released)
            }) {
                return ReleaseOutcome::Stale;
            }
            self.client_owners.insert(
                session_key.to_string(),
                ClientOwnershipRecord {
                    owner: incoming,
                    state: ClientOwnershipState::Released,
                },
            );
            self.subscription_intent.remove(session_key);
            return ReleaseOutcome::Released(self.invalidate_and_remove(session_key));
        }
        if self.client_owners.contains_key(session_key) {
            return ReleaseOutcome::Stale;
        }
        self.subscription_intent.remove(session_key);
        ReleaseOutcome::Released(self.invalidate_and_remove(session_key))
    }

    fn try_claim_start_if_unchanged(
        &mut self,
        session_key: &str,
        expected_gen: u64,
        expected_owner: Option<ClientOwnershipRecord>,
    ) -> Option<(u64, Option<SubscriptionEntry>)> {
        if self.generations.get(session_key).copied() != Some(expected_gen) {
            return None;
        }
        if self.slots.contains_key(session_key) {
            return None;
        }
        if self.client_owners.get(session_key).copied() != expected_owner {
            return None;
        }
        if !self.has_subscription_intent(session_key) {
            return None;
        }
        Some(self.claim_start(session_key))
    }

    fn claim_start(&mut self, session_key: &str) -> (u64, Option<SubscriptionEntry>) {
        let gen = self.bump_gen(session_key);
        let prev = self
            .slots
            .insert(session_key.to_string(), SubscriptionSlot::Starting { gen });
        let prev_entry = match prev {
            Some(SubscriptionSlot::Active { entry, .. }) => Some(entry),
            _ => None,
        };
        (gen, prev_entry)
    }

    fn invalidate_and_remove(&mut self, session_key: &str) -> Option<SubscriptionEntry> {
        self.bump_gen(session_key);
        match self.slots.remove(session_key) {
            Some(SubscriptionSlot::Active { entry, .. }) => Some(entry),
            _ => None,
        }
    }

    fn unconditional_shutdown(&mut self, session_key: &str) -> Option<SubscriptionEntry> {
        if let Some(rec) = self.client_owners.get_mut(session_key) {
            rec.state = ClientOwnershipState::Released;
        }
        self.subscription_intent.remove(session_key);
        self.invalidate_and_remove(session_key)
    }

    fn release_unready(
        &mut self,
        session_key: &str,
        gen: u64,
    ) -> (Option<u64>, Option<SubscriptionEntry>) {
        match self.slots.get(session_key) {
            Some(SubscriptionSlot::Starting { gen: current }) if *current == gen => {
                let next_gen = self.bump_gen(session_key);
                self.slots.remove(session_key);
                (Some(next_gen), None)
            }
            Some(SubscriptionSlot::Active { gen: current, .. }) if *current == gen => {
                let next_gen = self.bump_gen(session_key);
                let entry = match self.slots.remove(session_key) {
                    Some(SubscriptionSlot::Active { entry, .. }) => Some(entry),
                    _ => None,
                };
                (Some(next_gen), entry)
            }
            _ => (None, None),
        }
    }

    fn is_starting_current(&self, session_key: &str, gen: u64) -> bool {
        self.generations.get(session_key).copied() == Some(gen)
            && matches!(
                self.slots.get(session_key),
                Some(SubscriptionSlot::Starting { gen: current }) if *current == gen
            )
    }

    fn is_active_current(&self, session_key: &str, gen: u64) -> bool {
        self.generations.get(session_key).copied() == Some(gen)
            && matches!(
                self.slots.get(session_key),
                Some(SubscriptionSlot::Active { gen: current, .. }) if *current == gen
            )
    }

    fn commit_active(
        &mut self,
        session_key: &str,
        gen: u64,
        entry: SubscriptionEntry,
    ) -> Result<(), SubscriptionEntry> {
        if !self.is_starting_current(session_key, gen) {
            return Err(entry);
        }
        self.slots.insert(
            session_key.to_string(),
            SubscriptionSlot::Active {
                gen,
                entry,
                ready: false,
            },
        );
        Ok(())
    }

    fn mark_ready(&mut self, session_key: &str, gen: u64) -> bool {
        if self.generations.get(session_key).copied() != Some(gen) {
            return false;
        }
        if let Some(SubscriptionSlot::Active {
            gen: current,
            ready,
            ..
        }) = self.slots.get_mut(session_key)
        {
            if *current == gen {
                *ready = true;
                return true;
            }
        }
        false
    }

    fn active_subscriber(&self, session_key: &str) -> Option<SessionSubscriber> {
        match self.slots.get(session_key) {
            Some(SubscriptionSlot::Active {
                entry,
                ready: true,
                ..
            }) => Some(entry.subscriber.clone()),
            _ => None,
        }
    }

    fn active_control(&self, session_key: &str) -> Option<SubscriptionControlHandle> {
        match self.slots.get(session_key) {
            Some(SubscriptionSlot::Active {
                entry,
                ready: true,
                ..
            }) => entry.control.clone(),
            _ => None,
        }
    }

    fn subscribed_or_starting_keys(&self) -> HashSet<String> {
        self.slots.keys().cloned().collect()
    }

    fn abort_all(&mut self) {
        self.next_gen = self.next_gen.wrapping_add(1).max(1);
        self.generations.clear();
        self.client_owners.clear();
        self.subscription_intent.clear();
        for (_, slot) in self.slots.drain() {
            if let SubscriptionSlot::Active { entry, .. } = slot {
                entry.task.abort();
            }
        }
    }

    #[cfg(test)]
    fn client_owner_record(&self, session_key: &str) -> Option<ClientOwnershipRecord> {
        self.client_owners.get(session_key).copied()
    }

    #[cfg(test)]
    fn active_generation(&self, session_key: &str) -> Option<u64> {
        match self.slots.get(session_key) {
            Some(SubscriptionSlot::Active { gen, .. }) => Some(*gen),
            _ => None,
        }
    }

    #[cfg(test)]
    fn has_starting_slot(&self, session_key: &str) -> bool {
        matches!(
            self.slots.get(session_key),
            Some(SubscriptionSlot::Starting { .. })
        )
    }
}

struct SubscriptionStartGuard {
    inner: Arc<Inner>,
    session_key: String,
    gen: u64,
    armed: bool,
}

impl SubscriptionStartGuard {
    fn new(inner: Arc<Inner>, session_key: String, gen: u64) -> Self {
        Self {
            inner,
            session_key,
            gen,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }

    fn release_now(&mut self) -> Option<u64> {
        if !self.armed {
            return None;
        }
        self.armed = false;
        let (released_gen, removed) = self
            .inner
            .subscriptions
            .lock()
            .ok()
            .map(|mut subscriptions| subscriptions.release_unready(&self.session_key, self.gen))
            .unwrap_or((None, None));
        if let Some(entry) = removed {
            entry.task.abort();
        }
        released_gen
    }
}

impl Drop for SubscriptionStartGuard {
    fn drop(&mut self) {
        let _ = self.release_now();
    }
}

#[cfg(test)]
type SubscribeBeforeConnectHook =
    Arc<dyn Fn(&str, u64) -> Result<(), RpcError> + Send + Sync>;

#[cfg(test)]
type SubscribeTestHook = Arc<
    dyn Fn(&str, u64) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>
        + Send
        + Sync,
>;

#[cfg(test)]
type AsyncUnitTestHook = Arc<
    dyn Fn() -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> + Send + Sync,
>;

#[cfg(test)]
type AsyncKeyTestHook = Arc<
    dyn Fn(&str) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> + Send + Sync,
>;

struct SessionConnection {
    client: Arc<DaemonClient>,
    tunnel: Option<LocalTunnel>,
}

fn default_state_dir() -> PathBuf {
    home_dir()
        .join("Library")
        .join("Application Support")
        .join("dev.timo.polytoken-gui")
}

fn default_polytoken_data_dir() -> PathBuf {
    home_dir().join(".local").join("share").join("polytoken")
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn rpc_error(code: impl Into<String>, message: impl Into<String>) -> RpcError {
    RpcError {
        code: code.into(),
        message: message.into(),
        http_status: None,
        retryable: None,
        raw: None,
    }
}

fn retryable_rpc_error(code: impl Into<String>, message: impl Into<String>) -> RpcError {
    RpcError {
        code: code.into(),
        message: message.into(),
        http_status: None,
        retryable: Some(true),
        raw: None,
    }
}

fn artifact_error(code: &str, message: impl Into<String>) -> RpcError {
    rpc_error(code, message)
}

async fn apply_model(
    client: &DaemonClient,
    model: &str,
    effort: Option<&str>,
) -> Result<(), ClientError> {
    match client.set_model(model, effort).await {
        Ok(_) => Ok(()),
        Err(ClientError::OperationConflict {
            status: 409, code, ..
        }) if code == "no_change" => Ok(()),
        Err(err) => Err(err),
    }
}

fn client_error_to_rpc(error: ClientError) -> RpcError {
    match error {
        ClientError::Unauthorized(message) => RpcError {
            code: "unauthorized".to_string(),
            message,
            http_status: Some(401),
            retryable: Some(false),
            raw: None,
        },
        ClientError::ResyncRequired { reason } => RpcError {
            code: "resync_required".to_string(),
            message: format!("daemon resync required: {reason}"),
            http_status: Some(409),
            retryable: Some(true),
            raw: None,
        },
        ClientError::OperationConflict {
            status,
            code,
            message,
        } => RpcError {
            code,
            message,
            http_status: Some(status),
            retryable: Some(false),
            raw: None,
        },
        ClientError::Http {
            status,
            code,
            message,
        } => RpcError {
            code,
            message,
            http_status: Some(status),
            retryable: None,
            raw: None,
        },
        ClientError::Transport(message) => RpcError {
            code: "transport_error".to_string(),
            message,
            http_status: None,
            retryable: Some(true),
            raw: None,
        },
        ClientError::Decode(message) => RpcError {
            code: "decode_error".to_string(),
            message,
            http_status: None,
            retryable: Some(false),
            raw: None,
        },
    }
}

fn fleet_error_to_rpc(error: FleetError) -> RpcError {
    match error {
        FleetError::UnknownSession(key) => {
            rpc_error("unknown_session", format!("unknown session: {key}"))
        }
        FleetError::UnknownArchiveToken(token) => rpc_error(
            "unknown_archive_token",
            format!("unknown archive token: {token}"),
        ),
        FleetError::InvalidArgument(message) => rpc_error("invalid_argument", message),
        FleetError::Timeout(message) => rpc_error("timeout", message),
        FleetError::Client(inner) => client_error_to_rpc(inner),
        FleetError::CommandFailed {
            command,
            status,
            stderr,
        } => rpc_error(
            "command_failed",
            format!("{command} failed (status={status:?}): {stderr}"),
        ),
        FleetError::Credential { path, reason } => {
            rpc_error("credential_error", format!("{path}: {reason}"))
        }
        FleetError::Spawn(message) => rpc_error("spawn_failed", message),
        FleetError::Ssh(message) => rpc_error("ssh_error", message),
        FleetError::MissingConfigEnv {
            missing,
            remediation,
        } => RpcError {
            code: "missing_config_env".to_string(),
            message: format!(
                "Missing required Polytoken config environment variable(s): {}. {remediation}",
                missing.join(", ")
            ),
            http_status: None,
            retryable: Some(false),
            raw: Some(json!({
                "missing": missing,
            })),
        },
        FleetError::ShellEnv(message) => RpcError {
            code: "shell_env_error".to_string(),
            message,
            http_status: None,
            retryable: Some(false),
            raw: None,
        },
        FleetError::Io(error) => rpc_error("io_error", error.to_string()),
        FleetError::Json(error) => rpc_error("json_error", error.to_string()),
    }
}

fn host_fs_error_to_rpc(error: HostFsError) -> RpcError {
    match error {
        HostFsError::UnsupportedRemote(host_id) => RpcError {
            code: "unsupported_remote".to_string(),
            message: format!("Filesystem operations are not available over SSH yet ({host_id})"),
            http_status: None,
            retryable: Some(false),
            raw: Some(json!({ "host_id": host_id })),
        },
        HostFsError::PathOutsideRoot(path) => {
            rpc_error("path_outside_root", format!("path escapes project root: {path}"))
        }
        HostFsError::InvalidPath(msg) => rpc_error("invalid_path", msg),
        HostFsError::NotFound(path) => rpc_error("not_found", format!("path not found: {path}")),
        HostFsError::NotADirectory(path) => {
            rpc_error("not_a_directory", format!("not a directory: {path}"))
        }
        HostFsError::NotAFile(path) => rpc_error("not_a_file", format!("not a file: {path}")),
        HostFsError::BinaryFile(path) => rpc_error(
            "binary_file",
            format!("binary file cannot be read as UTF-8 text: {path}"),
        ),
        HostFsError::FileTooLarge { size, max_bytes } => RpcError {
            code: "file_too_large".to_string(),
            message: format!("file size {size} exceeds limit of {max_bytes} bytes"),
            http_status: None,
            retryable: Some(false),
            raw: Some(json!({ "size": size, "max_bytes": max_bytes })),
        },
        HostFsError::UnsupportedImageFormat(path) => rpc_error(
            "unsupported_image_format",
            format!("unsupported image format: {path}"),
        ),
        HostFsError::FileConflict { current_hash } => RpcError {
            code: "file_conflict".to_string(),
            message: "File changed on disk before save".to_string(),
            http_status: Some(409),
            retryable: Some(false),
            raw: Some(json!({ "current_hash": current_hash })),
        },
        HostFsError::Io(err) => rpc_error("io_error", err.to_string()),
    }
}

async fn resolve_fs_host_and_root(
    inner: &Arc<Inner>,
    target: &FsTarget,
) -> Result<(String, PathBuf), RpcError> {
    let (host, raw_root) = if let Some(key) = target.session_key.as_deref() {
        let rt = current_runtime(inner, key).await?;
        (rt.summary.host_id, rt.summary.project_path)
    } else {
        let host = target.host_id.clone().unwrap_or_else(|| "local".to_string());
        let root = target
            .project_root
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                rpc_error("invalid_argument", "either session_key or project_root is required")
            })?;
        (host, root.to_string())
    };
    let root = if host == "local" {
        expand_tilde_local(&raw_root)
    } else {
        PathBuf::from(&raw_root)
    };
    Ok((host, root))
}

async fn resolve_fs_target(
    inner: &Arc<Inner>,
    target: &FsTarget,
) -> Result<(Box<dyn pt_fleet::HostFs>, PathBuf), RpcError> {
    let (host, root) = resolve_fs_host_and_root(inner, target).await?;
    Ok((host_fs_for_host(&host), root))
}

fn watcher_error_to_rpc(err: WatcherError) -> RpcError {
    match err {
        WatcherError::UnsupportedRemote(host) => RpcError {
            code: "unsupported_remote".to_string(),
            message: format!("File watching is not available over SSH yet ({host})"),
            http_status: None,
            retryable: Some(false),
            raw: Some(json!({ "host_id": host })),
        },
        WatcherError::PathOutsideRoot(path) => {
            rpc_error("path_outside_root", format!("path escapes project root: {path}"))
        }
        WatcherError::InvalidPath(msg) => rpc_error("invalid_path", msg),
        WatcherError::NotFound(path) => rpc_error("not_found", format!("path not found: {path}")),
        WatcherError::NotADirectory(path) => {
            rpc_error("not_a_directory", format!("not a directory: {path}"))
        }
        WatcherError::WatchNotFound(id) => {
            rpc_error("not_found", format!("watch not found: {id}"))
        }
        WatcherError::Notify(msg) => rpc_error("watcher_error", msg),
        WatcherError::Io(err) => rpc_error("io_error", err.to_string()),
    }
}

fn pty_error_to_rpc(err: PtyError) -> RpcError {
    match err {
        PtyError::UnsupportedRemote(host) => RpcError {
            code: "unsupported_remote".to_string(),
            message: format!("integrated terminal is not available over SSH yet ({host})"),
            http_status: None,
            retryable: Some(false),
            raw: None,
        },
        PtyError::SessionArchived(key) => {
            rpc_error("session_archived", format!("session is archived: {key}"))
        }
        PtyError::PathOutsideRoot(path) => rpc_error("path_outside_root", format!("path escapes project root: {path}")),
        PtyError::InvalidArgument(msg) => rpc_error("invalid_argument", msg),
        PtyError::NotFound(id) => rpc_error("not_found", format!("terminal not found: {id}")),
        PtyError::TerminalClosed(id) => rpc_error("terminal_closed", format!("terminal is closed: {id}")),
        PtyError::Io(msg) => rpc_error("io_error", msg),
    }
}

async fn resolve_terminal_target(
    inner: &Arc<Inner>,
    session_key: &str,
    host_id: Option<&str>,
    project_root: Option<&str>,
) -> Result<PathBuf, RpcError> {
    let (existing, is_archived_in_fleet) = {
        let fleet = inner.fleet.lock().await;
        let existing = fleet
            .sessions
            .get(session_key)
            .map(|rt| (rt.summary.host_id.clone(), rt.summary.project_path.clone()));
        let archived = fleet
            .archived_recent
            .iter()
            .any(|e| e.session_key == session_key)
            || fleet.stopping_sessions.contains_key(session_key);
        (existing, archived)
    };
    if existing.is_none() {
        let is_archived_in_store = inner
            .membership
            .lock()
            .ok()
            .is_some_and(|m| m.snapshot().archived.contains_key(session_key));
        if is_archived_in_fleet || is_archived_in_store {
            return Err(pty_error_to_rpc(PtyError::SessionArchived(
                session_key.to_string(),
            )));
        }
    }
    let (host, raw_root) = if let Some(pair) = existing {
        pair
    } else {
        let host = host_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                if let Some(rest) = session_key.strip_prefix("ssh:") {
                    let alias = rest.split(':').next().unwrap_or(rest);
                    Some(format!("ssh:{alias}"))
                } else if session_key.starts_with("local:") {
                    Some("local".to_string())
                } else {
                    None
                }
            })
            .ok_or_else(|| rpc_error("session_not_found", format!("unknown session: {session_key}")))?;
        if host != "local" {
            return Err(pty_error_to_rpc(PtyError::UnsupportedRemote(host)));
        }
        let root = project_root
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| rpc_error("session_not_found", format!("unknown session: {session_key}")))?;
        (host, root.to_string())
    };
    if host != "local" {
        return Err(pty_error_to_rpc(PtyError::UnsupportedRemote(host)));
    }
    Ok(expand_tilde_local(&raw_root))
}

fn ok_envelope(data: Value) -> Value {
    serde_json::to_value(RpcEnvelopeResult::<Value>::ok(data))
        .unwrap_or_else(|_| json!({ "ok": true, "data": null }))
}

fn error_envelope(error: RpcError) -> Value {
    serde_json::to_value(RpcEnvelopeResult::<Value>::err(error)).unwrap_or_else(|_| {
        json!({
            "ok": false,
            "error": { "code": "internal_error", "message": "failed to encode error" }
        })
    })
}

fn encode<T: Serialize>(value: T) -> Result<Value, RpcError> {
    serde_json::to_value(value).map_err(|error| rpc_error("serialization_error", error.to_string()))
}

fn empty_activity() -> SessionActivitySummary {
    SessionActivitySummary::default()
}

fn max_optional_u64(a: Option<u64>, b: Option<u64>) -> Option<u64> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.max(y)),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

fn reconcile_unread_error(
    turn_in_flight: bool,
    prev_error: Option<&str>,
    prev_unread_error: bool,
    acknowledged_error: &mut Option<String>,
    next_error: Option<&str>,
) -> bool {
    if turn_in_flight {
        return false;
    }
    let Some(err) = next_error else {
        *acknowledged_error = None;
        return false;
    };
    if acknowledged_error.as_deref() == Some(err) {
        return false;
    }
    if prev_error != Some(err) {
        return true;
    }
    prev_unread_error
}

fn empty_risk() -> ArchiveRiskSummary {
    ArchiveRiskSummary {
        requires_double_confirm: false,
        at_risk_items: Vec::new(),
    }
}

fn local_host_summary() -> HostSummary {
    HostSummary {
        host_id: "local".to_string(),
        label: "Local".to_string(),
        is_local: true,
        ssh_target: None,
        connection_state: HostConnectionState::Connected,
        last_error: None,
    }
}

fn host_summary_for(alias: &str, state: HostConnectionState, error: Option<String>) -> HostSummary {
    HostSummary {
        host_id: format!("ssh:{alias}"),
        label: alias.to_string(),
        is_local: false,
        ssh_target: Some(alias.to_string()),
        connection_state: state,
        last_error: error,
    }
}

fn runtime_from_local(discovered: DiscoveredSession) -> SessionRuntime {
    SessionRuntime {
        summary: discovered.summary,
        session_dir: Some(discovered.session_dir),
        record: discovered.record,
        token: discovered.token,
        ssh_alias: None,
        artifacts: discovered.artifacts,
        acknowledged_error: None,
    }
}

fn runtime_from_ssh(discovered: SshDiscoveredSession) -> SessionRuntime {
    let alias = discovered.config.alias.clone();
    let host_id = format!("ssh:{alias}");
    let mut summary = discovered.summary;
    summary.host_id = host_id.clone();
    summary.session_key = format!("{host_id}:{}", summary.session_id);
    summary.remote_host_label = Some(alias.clone());
    SessionRuntime {
        summary,
        session_dir: None,
        record: discovered.record,
        token: discovered.credential,
        ssh_alias: Some(alias),
        artifacts: Vec::new(),
        acknowledged_error: None,
    }
}

fn runtime_from_archived(entry: &ArchivedSessionEntry) -> SessionRuntime {
    SessionRuntime {
        summary: SessionSummary {
            session_key: entry.session_key.clone(),
            host_id: entry.host_id.clone(),
            remote_host_label: entry.host_id.strip_prefix("ssh:").map(str::to_string),
            session_id: entry.session_id.clone(),
            project_path: entry.project_path.clone(),
            project_name: entry.project_name.clone(),
            title: entry.title.clone(),
            starred: false,
            started_at: None,
            last_active_at_ms: u64::try_from(entry.archived_at_ms).ok(),
            last_user_prompt_at_ms: None,
            latest_fyi: None,
            harness_type: None,
            lifecycle: SessionLifecycleState::Stopped,
            activity: empty_activity(),
            warm_cache: WarmCacheStatus::UnknownOrCold { pause_reason: None },
            archive_risk: empty_risk(),
        },
        session_dir: None,
        record: None,
        token: None,
        ssh_alias: None,
        artifacts: Vec::new(),
        acknowledged_error: None,
    }
}

fn daemon_signature(runtime: &SessionRuntime) -> Option<String> {
    if runtime.summary.lifecycle != SessionLifecycleState::Live {
        return None;
    }
    match &runtime.record {
        Some(record) => Some(format!(
            "pid={:?};tok={:?};port={:?};start={:?}",
            record.pid, record.process_start_token, record.port, record.started_at
        )),
        None => Some("live:no-record".to_string()),
    }
}

fn merge_runtime(existing: &mut SessionRuntime, discovered: SessionRuntime) {
    let was_live = existing.summary.lifecycle == SessionLifecycleState::Live;
    let now_live = discovered.summary.lifecycle == SessionLifecycleState::Live;
    let same_live_daemon =
        was_live && now_live && daemon_signature(existing) == daemon_signature(&discovered);
    match (was_live, now_live) {
        (true, true) if same_live_daemon => {
            existing.session_dir = discovered.session_dir;
            existing.record = discovered.record;
            existing.token = discovered.token;
            existing.artifacts = discovered.artifacts;
            if existing.summary.started_at.is_none() {
                existing.summary.started_at = discovered.summary.started_at;
            }
            existing.summary.last_active_at_ms = max_optional_u64(
                existing.summary.last_active_at_ms,
                discovered.summary.last_active_at_ms,
            );
            if existing.summary.latest_fyi.is_none() {
                existing.summary.latest_fyi = discovered.summary.latest_fyi;
            }
            if existing.summary.project_path.is_empty() {
                existing.summary.project_path = discovered.summary.project_path;
                existing.summary.project_name = discovered.summary.project_name;
            }
            if existing.summary.title.is_empty() {
                existing.summary.title = discovered.summary.title;
            }
            if discovered.summary.activity.discreet_error.is_some() {
                let next_err = discovered.summary.activity.discreet_error.clone();
                let next_unread_error = reconcile_unread_error(
                    existing.summary.activity.turn_in_flight,
                    existing.summary.activity.discreet_error.as_deref(),
                    existing.summary.activity.unread_error,
                    &mut existing.acknowledged_error,
                    next_err.as_deref(),
                );
                existing.summary.activity.discreet_error = next_err;
                existing.summary.activity.unread_error = next_unread_error;
                existing.summary.archive_risk = discovered.summary.archive_risk;
            }
            if let WarmCacheStatus::Warm { expires_at_ms, .. } = &existing.summary.warm_cache {
                if *expires_at_ms <= now_ms() {
                    existing.summary.warm_cache =
                        WarmCacheStatus::UnknownOrCold { pause_reason: None };
                }
            }
        }
        (true, true) => {
            // Different live daemon instance for the same session key: replace runtime cleanly
            // so old activity/warm_cache/archive_risk/acknowledged_error do not leak across daemons.
            let title = existing.summary.title.clone();
            let starred = existing.summary.starred;
            let started_at = existing.summary.started_at.clone();
            let last_active_at_ms = existing.summary.last_active_at_ms;
            let latest_fyi = existing.summary.latest_fyi.clone();
            *existing = discovered;
            if existing.summary.title.is_empty() && !title.is_empty() {
                existing.summary.title = title;
            }
            existing.summary.starred = existing.summary.starred || starred;
            existing.summary.started_at = existing.summary.started_at.clone().or(started_at);
            existing.summary.last_active_at_ms =
                max_optional_u64(existing.summary.last_active_at_ms, last_active_at_ms);
            existing.summary.latest_fyi = existing.summary.latest_fyi.clone().or(latest_fyi);
        }
        (false, false) => {
            let unread_completion = existing.summary.activity.unread_completion;
            *existing = discovered;
            existing.summary.activity.unread_completion = unread_completion;
        }
        (true, false) => {
            let title = existing.summary.title.clone();
            let starred = existing.summary.starred;
            let started_at = existing.summary.started_at.clone();
            let last_active_at_ms = existing.summary.last_active_at_ms;
            let latest_fyi = existing.summary.latest_fyi.clone();
            let unread_completion = existing.summary.activity.unread_completion;
            *existing = discovered;
            if !title.is_empty() {
                existing.summary.title = title;
            }
            existing.summary.starred = starred;
            existing.summary.started_at = existing.summary.started_at.clone().or(started_at);
            existing.summary.last_active_at_ms =
                max_optional_u64(existing.summary.last_active_at_ms, last_active_at_ms);
            existing.summary.latest_fyi = existing.summary.latest_fyi.clone().or(latest_fyi);
            existing.summary.activity.unread_completion = unread_completion;
        }
        (false, true) => {
            *existing = discovered;
        }
    }
}

fn kind_tag_for_wire(kind: &InterrogativeType) -> InterrogativeKindTag {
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

/// Reset all history-derived tracker state when the daemon epoch changes or history rewinds,
/// so stale continuations, `last_raw_index`, `history_offset`, and activity state cannot hide
/// replacement items at reused indices.
fn reconcile_tracker_for_sync_boundary(
    tracker: &mut BackgroundTracker,
    sync: &SessionSyncSnapshotV1,
) -> bool {
    let epoch_changed = tracker
        .history_scan_epoch
        .as_deref()
        .is_some_and(|epoch| epoch != sync.daemon_epoch)
        || tracker
            .last_daemon_epoch
            .as_deref()
            .is_some_and(|epoch| epoch != sync.daemon_epoch);
    let history_rewound = sync.history.total_items < tracker.rewind_boundary_items();
    if epoch_changed || history_rewound {
        tracker.reset_history_progress();
        true
    } else {
        if tracker
            .history_scan_total_items
            .is_some_and(|scan_total| sync.history.total_items < scan_total)
        {
            tracker.clear_history_continuation();
        }
        false
    }
}

/// Reconcile a polled `/sync`, `/state`, and optional `HistoryTail` into `BackgroundTracker`
/// via the shared `SessionActivityMachine`.
///
/// - Feeds every intervening history item (`UserMessage` / `TurnOutcomeV1`) through the shared
///   activity state machine instead of inferring from a single snapshot or `notification_count`.
/// - Infer a private outcome only after an idle snapshot and complete history agree.
fn apply_polled_activity_snapshot(
    tracker: &mut BackgroundTracker,
    sync: &SessionSyncSnapshotV1,
    state: &SessionStateSnapshot,
    initial_offset: u64,
    continuation_invalidated: bool,
    history_tail: Option<Result<&HistoryTail, &str>>,
    last_active_at_ms: &mut Option<u64>,
) {
    let live_turn_state = sync.turn.as_ref().filter(|t| t.phase != "idle");
    let live_turn_id = live_turn_state.map(|t| {
        t.prompt_id
            .clone()
            .unwrap_or_else(|| format!("turn-{}", t.generation))
    });
    let live_turn_in_flight = state.turn_in_flight || live_turn_state.is_some();
    let systemic_error = summarize_systemic_failure(&state.systemic_failure);

    let record_cancellation = |activity: &mut SessionActivityMachine| {
        if let Some(turn) = sync.turn.as_ref().filter(|turn| turn.cancel_requested) {
            activity.record_cancellation(turn.prompt_id.as_deref());
        }
    };

    let reconcile_live = |activity: &mut SessionActivityMachine,
                          covered_total: Option<u64>,
                          saw_outcome: bool| {
        if let Some(turn_id) = &live_turn_id {
            activity.apply(ActivityTransition::TurnStarted { turn_id: turn_id.clone() });
        } else if live_turn_in_flight {
            if !saw_outcome {
                activity.apply(ActivityTransition::AnonymousTurnStarted);
            }
        } else if activity.turn_in_flight() {
            if covered_total == Some(sync.history.total_items) {
                record_cancellation(activity);
                activity.finalize_idle_turn();
                return;
            }
            // No complete tail, or history raced ahead of the idle snapshot.
            activity.apply(ActivityTransition::TurnDisappearedWithoutOutcome);
        }
        record_cancellation(activity);
    };

    // A missing continuation on a short page cannot establish an idle boundary.
    // Retry from fresh without committing partial fingerprints or offsets.
    if let Some(Ok(tail)) = history_tail {
        let start = if tail.restarted_from_fresh { 0 } else { initial_offset };
        if tail.is_complete()
            && (tail.pages.last().is_some_and(|page| page.value.truncated)
                || tail.total_items.is_some_and(|total| start + (tail.item_count() as u64) < total))
        {
            tracker.history_tail_incomplete = true;
            tracker.clear_history_continuation();
            return;
        }
    }

    let history_rewound_in_tail = matches!(
        history_tail,
        Some(Ok(tail))
            if (initial_offset == 0 || tail.restarted_from_fresh)
                && tail
                    .total_items
                    .is_some_and(|total| total < tracker.rewind_boundary_items())
    );
    if history_rewound_in_tail {
        tracker.reset_history_progress();
    } else if let Some(Ok(tail)) = history_tail {
        if let Some(diverge_index) = tracker.first_prefix_mismatch_index(tail.items()) {
            tracker.reset_history_progress();
            tracker.initial_baseline_total_items = Some(diverge_index);
            tracker.last_daemon_epoch = Some(sync.daemon_epoch.clone());
            if initial_offset > 0 && !tail.restarted_from_fresh {
                tracker.history_tail_incomplete = true;
                return;
            }
        }
    }

    if !tracker.initialized {
        match history_tail {
            Some(Ok(tail)) => {
                let effective_offset = if tail.restarted_from_fresh {
                    0
                } else {
                    initial_offset
                };
                let next_offset = effective_offset.saturating_add(tail.item_count() as u64);
                let covered_total = tail.total_items.unwrap_or(next_offset);
                let baseline_limit = *tracker
                    .initial_baseline_total_items
                    .get_or_insert(covered_total);
                let prev_last_raw = tracker.last_raw_index;
                let mut max_raw: Option<u64> = prev_last_raw;
                let mut finalized_turn_ids = Vec::new();
                let mut finalized_seen = HashSet::new();
                let mut outcome_turn_ids = HashSet::new();
                let mut post_baseline_items = Vec::new();

                for (index, item) in tail.items().enumerate() {
                    tracker.record_item_fingerprint(item);
                    max_raw = Some(max_raw.map_or(item.raw_index, |cur| cur.max(item.raw_index)));
                    tracker.observe_history_time(item, last_active_at_ms);
                    if effective_offset + index as u64 >= baseline_limit {
                        post_baseline_items.push(item);
                        continue;
                    }
                    let turn_id = match &item.body {
                        PublicHistoryBodyV1::TurnOutcomeV1(outcome) => {
                            outcome_turn_ids.insert(outcome.prompt_id.clone());
                            Some(outcome.prompt_id.as_str())
                        }
                        PublicHistoryBodyV1::UserMessage(_)
                        | PublicHistoryBodyV1::AssistantMessage(_) => item.prompt_id.as_deref(),
                        _ => None,
                    };
                    if let Some(id) = turn_id {
                        if finalized_seen.insert(id.to_string()) {
                            finalized_turn_ids.push(id.to_string());
                        }
                    }
                }

                tracker.history_offset = next_offset;
                tracker.last_raw_index = max_raw;
                tracker.record_processed_high_water(next_offset, max_raw);
                tracker.last_daemon_epoch = Some(sync.daemon_epoch.clone());

                let checkpoint_behind_current = covered_total < sync.history.total_items;
                let has_post_baseline_history = !post_baseline_items.is_empty()
                    || covered_total > baseline_limit
                    || sync.history.total_items > baseline_limit;
                let baseline_complete = next_offset >= baseline_limit
                    || (tail.is_complete() && !continuation_invalidated);

                if !has_post_baseline_history
                    && tail.is_complete()
                    && !continuation_invalidated
                    && !checkpoint_behind_current
                {
                    let live_turn_already_finalized = live_turn_id.as_deref().is_some_and(|id| {
                        outcome_turn_ids.contains(id) || tracker.activity.is_turn_finalized(id)
                    });
                    let effective_live_turn_id = if live_turn_already_finalized {
                        None
                    } else {
                        live_turn_id.clone()
                    };
                    let anonymous_turn_in_flight = live_turn_in_flight
                        && effective_live_turn_id.is_none()
                        && !live_turn_already_finalized;
                    finalized_turn_ids.retain(|id| {
                        effective_live_turn_id.as_deref() != Some(id.as_str())
                            && (!anonymous_turn_in_flight
                                || outcome_turn_ids.contains(id.as_str())
                                || tracker.activity.is_turn_finalized(id.as_str()))
                    });

                    tracker.activity.apply(ActivityTransition::SeedBaseline {
                        finalized_turn_ids,
                        active_turn_id: effective_live_turn_id,
                        anonymous_turn_in_flight,
                        systemic_error,
                    });
                    record_cancellation(&mut tracker.activity);
                    tracker.initialized = true;
                    tracker.initial_baseline_total_items = None;
                    tracker.history_tail_incomplete = false;
                    tracker.clear_history_continuation();
                    tracker.last_cursor = sync.cursor.clone();
                    return;
                }

                // Only mark turns with confirmed outcomes as finalized while unseen or
                // post-baseline history exists, so in-flight turns whose outcomes live beyond
                // the original baseline boundary are not swallowed before incremental
                // reconciliation sees them.
                finalized_turn_ids.retain(|id| {
                    outcome_turn_ids.contains(id.as_str())
                        || tracker.activity.is_turn_finalized(id.as_str())
                });
                tracker.activity.apply(ActivityTransition::SeedBaseline {
                    finalized_turn_ids,
                    active_turn_id: None,
                    anonymous_turn_in_flight: false,
                    systemic_error,
                });

                if !baseline_complete {
                    tracker.history_tail_incomplete = true;
                    if !tail.is_complete() && !continuation_invalidated {
                        tracker.history_next_page = tail.next_page.clone();
                        tracker.history_scan_offset = next_offset;
                        tracker.history_scan_epoch = Some(sync.daemon_epoch.clone());
                        tracker.history_scan_total_items = tail.total_items;
                    } else {
                        tracker.clear_history_continuation();
                    }
                    return;
                }

                // Original baseline `[0, baseline_limit)` is complete: lock in initialization
                // and reconcile items at or beyond `baseline_limit` incrementally.
                tracker.initialized = true;
                tracker.initial_baseline_total_items = None;

                let mut saw_outcome = false;
                for item in post_baseline_items {
                    if prev_last_raw.is_some_and(|prev| item.raw_index <= prev) {
                        continue;
                    }
                    match &item.body {
                        PublicHistoryBodyV1::UserMessage(_)
                        | PublicHistoryBodyV1::AssistantMessage(_) => {
                            if let Some(prompt_id) = item.prompt_id.as_deref() {
                                tracker.activity.apply(ActivityTransition::TurnStarted {
                                    turn_id: prompt_id.to_string(),
                                });
                            }
                        }
                        PublicHistoryBodyV1::TurnOutcomeV1(outcome) => {
                            saw_outcome = true;
                            tracker.activity.apply(ActivityTransition::TurnOutcome {
                                turn_id: outcome.prompt_id.clone(),
                                outcome: classify_turn_outcome(&outcome.outcome, None),
                            });
                        }
                        _ => {}
                    }
                }

                if !tail.is_complete() || continuation_invalidated || checkpoint_behind_current {
                    tracker.history_tail_incomplete = true;
                    if !tail.is_complete() && !continuation_invalidated {
                        tracker.history_next_page = tail.next_page.clone();
                        tracker.history_scan_offset = next_offset;
                        tracker.history_scan_epoch = Some(sync.daemon_epoch.clone());
                        tracker.history_scan_total_items = tail.total_items;
                    } else {
                        tracker.clear_history_continuation();
                    }
                    return;
                }

                tracker.history_tail_incomplete = false;
                tracker.clear_history_continuation();

                reconcile_live(&mut tracker.activity, Some(covered_total), saw_outcome);

                if !tracker.activity.is_outcome_pending() {
                    tracker.last_cursor = sync.cursor.clone();
                }
            }
            Some(Err(err_msg)) => {
                if continuation_invalidated {
                    tracker.clear_history_continuation();
                }
                // Initial history fetch failed: keep `initialized = false`, record the
                // History error domain, and do not advance cursor/offset so subsequent
                // polls retry baseline acquisition.
                tracker
                    .activity
                    .apply(ActivityTransition::SetDomainError {
                        domain: SessionErrorDomain::Systemic,
                        message: systemic_error,
                    });
                tracker
                    .activity
                    .apply(ActivityTransition::SetDomainError {
                        domain: SessionErrorDomain::History,
                        message: Some(format!("history tail fetch failed: {err_msg}")),
                    });
            }
            None => {
                tracker
                    .activity
                    .apply(ActivityTransition::SetDomainError {
                        domain: SessionErrorDomain::Systemic,
                        message: systemic_error,
                    });
            }
        }
        return;
    }

    tracker
        .activity
        .apply(ActivityTransition::SetDomainError {
            domain: SessionErrorDomain::Systemic,
            message: systemic_error,
        });

    match history_tail {
        Some(Ok(tail)) => {
            tracker
                .activity
                .apply(ActivityTransition::SetDomainError {
                    domain: SessionErrorDomain::History,
                    message: None,
                });
            let effective_offset = if tail.restarted_from_fresh {
                0
            } else {
                initial_offset
            };
            let mut next_raw = tracker.last_raw_index;
            let next_offset = effective_offset.saturating_add(tail.item_count() as u64);
            let mut saw_outcome = false;
            for item in tail.items() {
                if tracker
                    .last_raw_index
                    .is_some_and(|prev| item.raw_index <= prev)
                {
                    continue;
                }
                next_raw = Some(next_raw.map_or(item.raw_index, |cur| cur.max(item.raw_index)));
                tracker.observe_history_time(item, last_active_at_ms);
                match &item.body {
                    PublicHistoryBodyV1::UserMessage(_)
                    | PublicHistoryBodyV1::AssistantMessage(_) => {
                        if let Some(prompt_id) = item.prompt_id.as_deref() {
                            tracker.activity.apply(ActivityTransition::TurnStarted {
                                turn_id: prompt_id.to_string(),
                            });
                        }
                    }
                    PublicHistoryBodyV1::TurnOutcomeV1(outcome) => {
                        saw_outcome = true;
                        tracker.activity.apply(ActivityTransition::TurnOutcome {
                            turn_id: outcome.prompt_id.clone(),
                            outcome: classify_turn_outcome(&outcome.outcome, None),
                        });
                    }
                    _ => {}
                }
            }
            tracker.last_daemon_epoch = Some(sync.daemon_epoch.clone());

            let covered_total = tail.total_items.unwrap_or(next_offset);
            let checkpoint_behind_current = covered_total < sync.history.total_items;

            if !tail.is_complete() || continuation_invalidated || checkpoint_behind_current {
                // More history pages remain, continuation was rejected, or the completed
                // checkpoint predates newer history: defer final live-snapshot reconciliation
                // and `last_cursor` advancement until a fresh scan catches up.
                tracker.history_offset = next_offset;
                tracker.last_raw_index = next_raw;
                for item in tail.items() {
                    if next_raw.is_some_and(|max_idx| item.raw_index <= max_idx) {
                        tracker.record_item_fingerprint(item);
                    }
                }
                tracker.record_processed_high_water(next_offset, next_raw);
                tracker.history_tail_incomplete = true;
                if !tail.is_complete() && !continuation_invalidated {
                    tracker.history_next_page = tail.next_page.clone();
                    tracker.history_scan_offset = next_offset;
                    tracker.history_scan_epoch = Some(sync.daemon_epoch.clone());
                    tracker.history_scan_total_items = tail.total_items;
                } else {
                    tracker.clear_history_continuation();
                }
                return;
            }

            tracker.history_tail_incomplete = false;
            tracker.clear_history_continuation();

            reconcile_live(&mut tracker.activity, Some(covered_total), saw_outcome);

            // Only advance the history cursor once no active turn is awaiting outcome confirmation.
            if !tracker.activity.is_outcome_pending() {
                tracker.history_offset = next_offset;
                tracker.last_raw_index = next_raw;
                for item in tail.items() {
                    if next_raw.is_some_and(|max_idx| item.raw_index <= max_idx) {
                        tracker.record_item_fingerprint(item);
                    }
                }
                tracker.record_processed_high_water(next_offset, next_raw);
                tracker.last_cursor = sync.cursor.clone();
            }
        }
        Some(Err(err_msg)) => {
            if continuation_invalidated {
                tracker.clear_history_continuation();
            }
            tracker
                .activity
                .apply(ActivityTransition::SetDomainError {
                    domain: SessionErrorDomain::History,
                    message: Some(format!("history tail fetch failed: {err_msg}")),
                });
            // Do not advance history_offset / last_raw_index / last_cursor on fetch failure.
            reconcile_live(&mut tracker.activity, None, false);
        }
        None => reconcile_live(&mut tracker.activity, None, false),
    }
}

struct PolledHistoryFetch {
    result: Option<Result<HistoryTail, String>>,
    first_observed_total_items: Option<u64>,
    min_observed_total_items: Option<u64>,
    observed_rewind: bool,
    effective_initial_offset: u64,
    invalidate_continuation: bool,
}

impl PolledHistoryFetch {
    fn apply_to(
        &self,
        tracker: &mut BackgroundTracker,
        sync: &SessionSyncSnapshotV1,
        state: &SessionStateSnapshot,
        last_active_at_ms: &mut Option<u64>,
    ) {
        if self.invalidate_continuation {
            tracker.clear_history_continuation();
        }
        let rewind_boundary = tracker.rewind_boundary_items();
        let observed_below_boundary = self
            .min_observed_total_items
            .is_some_and(|min_total| min_total < rewind_boundary);
        let unanchored_rewind = !tracker.initialized
            && tracker.initial_baseline_total_items.is_none()
            && rewind_boundary == 0
            && self.observed_rewind;
        if observed_below_boundary || unanchored_rewind {
            // A shorter checkpoint was observed below the tracker's processed/baseline
            // boundary (or during an unanchored initial scan like 100 -> 98 -> 102): reset
            // stale progress and anchor the baseline to the shortest observed checkpoint so
            // replacement items beyond it are reconciled incrementally.
            tracker.reset_history_progress();
            if let Some(min_total) = self.min_observed_total_items {
                tracker.initial_baseline_total_items = Some(min_total);
                tracker.last_daemon_epoch = Some(sync.daemon_epoch.clone());
            }
        } else {
            if self.observed_rewind
                || self.min_observed_total_items.is_some_and(|min_total| {
                    tracker
                        .history_scan_total_items
                        .is_some_and(|scan_total| min_total < scan_total)
                })
            {
                // The rewind only affected unseen tail items above the processed/baseline
                // boundary: discard any stale continuation from a longer scan, but preserve
                // incremental progress and unread activity.
                tracker.clear_history_continuation();
            }
            if !tracker.initialized && tracker.initial_baseline_total_items.is_none() {
                // Keep the first checkpoint's boundary even if expiry discarded its pages,
                // and bind it to the current daemon epoch so a subsequent epoch change
                // resets it cleanly even when the fresh retry fails.
                if let Some(total) = self.first_observed_total_items {
                    tracker.initial_baseline_total_items = Some(total);
                    tracker.last_daemon_epoch = Some(sync.daemon_epoch.clone());
                }
            }
        }
        apply_polled_activity_snapshot(
            tracker,
            sync,
            state,
            self.effective_initial_offset,
            self.invalidate_continuation,
            self.result
                .as_ref()
                .map(|res| res.as_ref().map_err(String::as_str)),
            last_active_at_ms,
        );
    }
}

fn is_invalid_history_continuation_error(err: &ClientError) -> bool {
    match err {
        ClientError::ResyncRequired { .. } => true,
        ClientError::Http {
            status: 400,
            code,
            ..
        } if code == "invalid_cursor" => true,
        _ => false,
    }
}

async fn fetch_polled_history_tail(
    client: &DaemonClient,
    start_token: Option<&str>,
    initial_offset: u64,
    deadline: tokio::time::Instant,
) -> PolledHistoryFetch {
    let mut next_token: Option<String> = start_token.map(str::to_string);
    let mut effective_initial_offset = if start_token.is_some() {
        initial_offset
    } else {
        0
    };
    let mut first_observed_total_items = None;
    let mut min_observed_total_items: Option<u64> = None;
    let mut max_observed_total_items: Option<u64> = None;
    let mut observed_rewind = false;
    let mut combined: Option<HistoryTail> = None;
    let mut fetch_err: Option<String> = None;
    let mut invalidate_continuation = false;
    let mut restart_count = 0usize;

    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            if combined.is_none() {
                fetch_err = Some("timed out fetching history tail".to_string());
            }
            break;
        }
        let checkpoint = next_token.as_deref().unwrap_or("fresh");
        // Fetch one page directly without internal 410 retries so timeout cancellation
        // cannot hide an expired continuation token and trap the poller in a retry loop.
        match tokio::time::timeout(
            remaining,
            client.get_history(Some(checkpoint), None, None),
        )
        .await
        {
            Ok(Ok(page)) => {
                let page_total = page.value.total_items;
                first_observed_total_items.get_or_insert(page_total);
                if max_observed_total_items.is_some_and(|prev_max| page_total < prev_max) {
                    observed_rewind = true;
                }
                max_observed_total_items = Some(
                    max_observed_total_items.map_or(page_total, |cur| cur.max(page_total)),
                );
                min_observed_total_items = Some(
                    min_observed_total_items.map_or(page_total, |cur| cur.min(page_total)),
                );
                let fetched_count = page.value.items.len() as u64;
                let total_items = Some(page_total);
                let continuation = page.value.next_page.clone();
                // A successful page fetch (including a fresh restart after 410) supersedes
                // any previously expired continuation token.
                invalidate_continuation = false;
                match &mut combined {
                    Some(acc) => {
                        acc.pages.push(page);
                        acc.total_items = total_items.or(acc.total_items);
                        acc.next_page = continuation.clone();
                    }
                    None => {
                        combined = Some(HistoryTail {
                            pages: vec![page],
                            total_items,
                            next_page: continuation.clone(),
                            restarted_from_fresh: restart_count > 0,
                        });
                    }
                }
                if continuation.is_none() || fetched_count == 0 {
                    break;
                }
                next_token = continuation;
            }
            Ok(Err(ClientError::ResyncRequired { ref reason }))
                if reason == "checkpoint_expired" =>
            {
                // Invalidate the expired continuation token immediately so even if the
                // subsequent `fresh` retry times out or fails, the caller clears
                // `history_next_page` instead of retrying the expired token forever.
                invalidate_continuation = true;
                restart_count += 1;
                effective_initial_offset = 0;
                combined = None;
                next_token = None;
                if restart_count > pt_client::MAX_HISTORY_CHECKPOINT_EXPIRED_RETRIES {
                    fetch_err = Some("resync required: checkpoint_expired".to_string());
                    break;
                }
                continue;
            }
            Ok(Err(err)) => {
                if is_invalid_history_continuation_error(&err) {
                    invalidate_continuation = true;
                    if let Some(acc) = combined.as_mut() {
                        // Never carry a rejected continuation token back out in partial results.
                        acc.next_page = None;
                    }
                }
                if combined.is_none() {
                    fetch_err = Some(err.to_string());
                }
                break;
            }
            Err(_) => {
                if combined.is_none() {
                    fetch_err = Some("timed out fetching history tail".to_string());
                }
                break;
            }
        }
    }

    let result = match (combined, fetch_err) {
        (Some(tail), _) => Some(Ok(tail)),
        (None, Some(err)) => Some(Err(err)),
        (None, None) => None,
    };

    PolledHistoryFetch {
        result,
        first_observed_total_items,
        min_observed_total_items,
        observed_rewind,
        effective_initial_offset,
        invalidate_continuation,
    }
}

struct BackgroundPollTarget {
    runtime: SessionRuntime,
    tracker: BackgroundTracker,
    managed_token: Option<u64>,
    identity: SessionIdentity,
    poll_gen: u64,
}

struct BackgroundPollOutcome {
    session_key: String,
    identity: SessionIdentity,
    poll_gen: u64,
    title: Option<String>,
    starred: Option<bool>,
    latest_fyi: Option<Option<String>>,
    last_active_at_ms: Option<u64>,
    activity: SessionActivitySummary,
    archive_risk: ArchiveRiskSummary,
    tracker: BackgroundTracker,
}

async fn poll_single_unsubscribed_session(
    inner: Arc<Inner>,
    target: BackgroundPollTarget,
) -> Option<BackgroundPollOutcome> {
    let BackgroundPollTarget {
        runtime,
        mut tracker,
        managed_token,
        identity,
        poll_gen,
    } = target;
    let session_key = runtime.summary.session_key.clone();
    if runtime.record.as_ref().and_then(|r| r.port).is_none() || runtime.token.is_none() {
        return None;
    }
    let connection = match tokio::time::timeout(
        Duration::from_millis(1200),
        connect_runtime(&inner, &runtime),
    )
    .await
    {
        Ok(Ok(conn)) => conn,
        Ok(Err(err)) => {
            tracker
                .activity
                .apply(ActivityTransition::SetDomainError {
                    domain: SessionErrorDomain::Systemic,
                    message: Some(err.message),
                });
            let activity = tracker.activity.summary(
                runtime.summary.activity.active_job_count,
                runtime.summary.activity.active_service_count,
                runtime.summary.activity.waiting_interrogative.clone(),
            );
            let mut summary_for_risk = runtime.summary.clone();
            summary_for_risk.activity = activity.clone();
            let archive_risk = unverified_daemon_risk(&summary_for_risk);
            return Some(BackgroundPollOutcome {
                session_key,
                identity,
                poll_gen,
                title: None,
                starred: None,
                latest_fyi: None,
                last_active_at_ms: runtime.summary.last_active_at_ms,
                activity,
                archive_risk,
                tracker,
            });
        }
        Err(_) => return None,
    };

    let client = connection.client.clone();
    let _tunnel = connection.tunnel;

    // Fetch /sync/summary ONCE BEFORE fetching detail snapshots so cached fingerprints can never
    // run ahead of an older /sync or /state detail read.
    let pre_fp: Option<SummaryFingerprint> = match tokio::time::timeout(
        Duration::from_millis(800),
        client.get_sync_summary(),
    )
    .await
    {
        Ok(Ok(summary_fetched)) => Some(SummaryFingerprint::from_wire(&summary_fetched.value)),
        _ => None,
    };

    if tracker.initialized
        && !tracker.history_tail_incomplete
        && !tracker.activity.is_outcome_pending()
        && runtime.summary.activity.discreet_error.is_none()
        && pre_fp.is_some()
        && tracker.last_summary_fp == pre_fp
    {
        return None;
    }

    let fetched = tokio::time::timeout(Duration::from_millis(1500), async {
        tokio::join!(client.get_sync(), client.get_state(), client.get_jobs())
    })
    .await;

    let Ok((sync_res, state_res, jobs_res)) = fetched else {
        return None;
    };

    let (Ok(sync), Ok(state)) = (sync_res, state_res) else {
        return None;
    };

    if let Some(expected_token) = managed_token {
        inner.bind_or_verify_managed_epoch(
            &runtime.summary.session_key,
            expected_token,
            &sync.value.daemon_epoch,
        );
    }

    let live_turn_in_flight = state.value.turn_in_flight
        || sync
            .value
            .turn
            .as_ref()
            .is_some_and(|t| t.phase != "idle");

    let waiting_interrogative = sync
        .value
        .interrogatives
        .first()
        .map(|item| WaitingInterrogativeSummary {
            id: item.interrogative_id.clone(),
            kind: kind_tag_for_wire(&item.preview.kind),
            summary: Some(item.preview.display.clone()).filter(|s| !s.is_empty()),
        })
        .or_else(|| {
            state
                .value
                .pending_interrogatives
                .first()
                .and_then(|event| match event {
                    DaemonEvent::AskUserQuestion(ev) => Some(WaitingInterrogativeSummary {
                        id: ev.interrogative_id.clone(),
                        kind: InterrogativeKindTag::AskUserQuestion,
                        summary: ev
                            .payload
                            .questions
                            .first()
                            .map(|q| q.question.clone())
                            .filter(|s| !s.is_empty()),
                    }),
                    DaemonEvent::Interrogative(ev) => Some(WaitingInterrogativeSummary {
                        id: ev.interrogative_id.clone(),
                        kind: kind_tag_for_wire(&ev.interrogative_type),
                        summary: Some(ev.question.clone()).filter(|s| !s.is_empty()),
                    }),
                    _ => None,
                })
        });

    let (active_job_count, active_service_count, jobs_error) = match &jobs_res {
        Ok(jobs) => {
            let mut j_count = 0u32;
            let mut s_count = 0u32;
            for job in jobs {
                if job_is_active(&job.status) {
                    if job.job_kind == "service" {
                        s_count += 1;
                    } else {
                        j_count += 1;
                    }
                }
            }
            (j_count, s_count, None)
        }
        Err(err) => {
            let mut j_count = 0u32;
            let mut s_count = 0u32;
            for job in &sync.value.jobs {
                if job_is_active(&job.status) {
                    if job.kind == "service" {
                        s_count += 1;
                    } else {
                        j_count += 1;
                    }
                }
            }
            (j_count, s_count, Some(format!("jobs fetch failed: {err}")))
        }
    };

    // Reset history-derived progress if the daemon epoch changed or history rewound.
    reconcile_tracker_for_sync_boundary(&mut tracker, &sync.value);

    let mut last_active_at_ms = runtime.summary.last_active_at_ms;
    let should_fetch_tail = !tracker.initialized
        || tracker.history_tail_incomplete
        || tracker.history_next_page.is_some()
        || sync.value.cursor != tracker.last_cursor
        || tracker.activity.is_outcome_pending()
        || (tracker.activity.turn_in_flight() && !live_turn_in_flight)
        || sync.value.history.total_items > tracker.history_offset
        || pre_fp
            .as_ref()
            .is_some_and(|fp| fp.history_total_items > tracker.history_offset);

    let fetched = if should_fetch_tail {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(1500);
        fetch_polled_history_tail(
            &client,
            tracker.history_next_page.as_deref(),
            tracker.history_scan_offset,
            deadline,
        )
        .await
    } else {
        PolledHistoryFetch {
            result: None,
            first_observed_total_items: None,
            min_observed_total_items: None,
            observed_rewind: false,
            effective_initial_offset: 0,
            invalidate_continuation: false,
        }
    };
    fetched.apply_to(
        &mut tracker,
        &sync.value,
        &state.value,
        &mut last_active_at_ms,
    );
    tracker
        .activity
        .apply(ActivityTransition::SetDomainError {
            domain: SessionErrorDomain::Jobs,
            message: jobs_error,
        });

    let activity =
        tracker
            .activity
            .summary(active_job_count, active_service_count, waiting_interrogative);
    let turn_in_flight = activity.turn_in_flight;

    let tail_incomplete = tracker.history_tail_incomplete
        || fetched.invalidate_continuation
        || fetched
            .result
            .as_ref()
            .is_some_and(|res| res.as_ref().is_ok_and(|tail| !tail.is_complete()));

    // Only cache pre_fp when baseline is initialized, history tail is complete,
    // it matches the fetched /sync + /state details, and no turn outcome is pending
    // or history/jobs fetch failed.
    tracker.last_summary_fp = if tracker.initialized
        && !tail_incomplete
        && !tracker.activity.is_outcome_pending()
        && tracker.activity.error_domains().history.is_none()
        && tracker.activity.error_domains().jobs.is_none()
    {
        pre_fp.filter(|fp| {
            fp.cursor == sync.value.cursor
                && fp.daemon_epoch == sync.value.daemon_epoch
                && fp.history_total_items == sync.value.history.total_items
                && fp.busy == turn_in_flight
                && fp.attention == activity.waiting_interrogative.is_some()
        })
    } else {
        None
    };

    let mut at_risk_items = Vec::new();
    if turn_in_flight {
        at_risk_items.push("active turn".to_string());
    }
    let pending_count = sync
        .value
        .interrogatives
        .len()
        .max(state.value.pending_interrogatives.len());
    if pending_count > 0 {
        at_risk_items.push(format!(
            "{pending_count} pending interrogative{}",
            plural(pending_count)
        ));
    }
    if active_job_count > 0 {
        at_risk_items.push(format!(
            "{active_job_count} running job{}",
            plural(active_job_count as usize)
        ));
    }
    if active_service_count > 0 {
        at_risk_items.push(format!(
            "{active_service_count} active service{}",
            plural(active_service_count as usize)
        ));
    }
    let archive_risk = ArchiveRiskSummary {
        requires_double_confirm: !at_risk_items.is_empty(),
        at_risk_items,
    };

    let title = if !state.value.session_title.trim().is_empty() {
        Some(state.value.session_title)
    } else {
        sync.value.title.filter(|t| !t.trim().is_empty())
    };

    let latest_fyi = state
        .value
        .conversation_updates
        .iter()
        .rev()
        .map(|update| update.text.trim())
        .find(|text| !text.is_empty())
        .map(str::to_string);

    Some(BackgroundPollOutcome {
        session_key,
        identity,
        poll_gen,
        title,
        starred: Some(state.value.session_starred),
        latest_fyi: Some(latest_fyi),
        last_active_at_ms,
        activity,
        archive_risk,
        tracker,
    })
}

async fn watch_local_fleet(weak: Weak<Inner>) {
    let mut interval = tokio::time::interval(Duration::from_millis(1000));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    interval.tick().await;
    loop {
        interval.tick().await;
        let Some(inner) = weak.upgrade() else {
            break;
        };
        let _ = refresh_local_fleet(&inner, true).await;
    }
}

async fn watch_ssh_fleet(weak: Weak<Inner>) {
    let mut interval = tokio::time::interval(Duration::from_millis(2000));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    interval.tick().await;
    loop {
        interval.tick().await;
        let Some(inner) = weak.upgrade() else {
            break;
        };
        let _ = refresh_ssh_fleet(&inner, true).await;
    }
}

async fn run_idle_daemon_reaper(weak: Weak<Inner>) {
    let Some(interval_dur) = weak.upgrade().and_then(|inner| {
        if !inner.idle_daemon_auto_reap_enabled {
            return None;
        }
        Some(inner.idle_daemon_reap_interval.max(Duration::from_millis(10)))
    }) else {
        return;
    };
    let mut interval = tokio::time::interval(interval_dur);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    interval.tick().await;
    loop {
        interval.tick().await;
        let Some(inner) = weak.upgrade() else {
            break;
        };
        let _ = sweep_idle_local_daemons(&inner).await;
    }
}

fn managed_instance_matches_runtime(inst: &ManagedDaemonInstance, rt: &SessionRuntime) -> bool {
    rt.ssh_alias.is_none()
        && rt.summary.lifecycle == SessionLifecycleState::Live
        && rt.summary.session_id == inst.session_id
        && rt.record.as_ref().and_then(|r| r.pid) == inst.pid
        && rt.record.as_ref().and_then(|r| r.port) == inst.port
}

struct ReapBlockGuard {
    inner: Arc<Inner>,
    session_key: String,
}

impl Drop for ReapBlockGuard {
    fn drop(&mut self) {
        if let Ok(mut blocked) = self.inner.reap_blocked_sessions.lock() {
            if let Some(count) = blocked.get_mut(&self.session_key) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    blocked.remove(&self.session_key);
                }
            }
        }
    }
}

async fn acquire_reap_block(inner: &Arc<Inner>, session_key: &str) -> ReapBlockGuard {
    loop {
        let mut fleet = inner.fleet.lock().await;
        if let Some(mut rx) = fleet.active_reap_waiter(session_key) {
            drop(fleet);
            while !*rx.borrow() {
                if rx.changed().await.is_err() {
                    break;
                }
            }
            continue;
        }
        if let Ok(mut blocked) = inner.reap_blocked_sessions.lock() {
            *blocked.entry(session_key.to_string()).or_insert(0) += 1;
        }
        return ReapBlockGuard {
            inner: Arc::clone(inner),
            session_key: session_key.to_string(),
        };
    }
}

fn sanitize_reap_field_path(path: &str) -> String {
    let cleaned: String = path
        .chars()
        .filter(|c| !c.is_control())
        .take(128)
        .collect();
    if cleaned.is_empty() {
        "<unnamed>".to_string()
    } else {
        cleaned
    }
}

fn format_unknown_wire_diagnostic(
    endpoint: &str,
    diag: &pt_wire::UnknownWireDiagnostic,
) -> String {
    let mut parts = vec![diag.reason.as_str().to_string()];
    if let Some(wire_type) = diag.wire_type.as_deref() {
        parts.push(format!("type={wire_type}"));
    }
    if !diag.unhandled_field_paths.is_empty() {
        let fields: Vec<String> = diag
            .unhandled_field_paths
            .iter()
            .map(|p| sanitize_reap_field_path(p))
            .collect();
        parts.push(format!("fields=[{}]", fields.join(", ")));
    }
    format!("{endpoint} ({})", parts.join(", "))
}

fn format_reap_probe_error(endpoint: &str, err: &ClientError) -> String {
    match err {
        ClientError::Decode(detail) => format!("{endpoint} (decode_error: {detail})"),
        ClientError::Http { status, code, .. } => format!("{endpoint} (http {status}: {code})"),
        ClientError::OperationConflict { status, code, .. } => {
            format!("{endpoint} (http {status}: {code})")
        }
        ClientError::Unauthorized(_) => format!("{endpoint} (unauthorized)"),
        ClientError::ResyncRequired { reason } => {
            format!("{endpoint} (resync_required: {reason})")
        }
        ClientError::Transport(_) => format!("{endpoint} (transport_error)"),
    }
}

fn reap_instance_matches_runtime(
    inner: &Inner,
    session_key: &str,
    daemon_sig: &Option<String>,
    instance_token: u64,
    rt: &SessionRuntime,
) -> bool {
    daemon_signature(rt) == *daemon_sig
        && inner.managed_local_instance(session_key).is_some_and(|inst| {
            inst.instance_token == instance_token && managed_instance_matches_runtime(&inst, rt)
        })
}

fn strip_reap_message<'a>(
    current: Option<&'a str>,
    previous_reap: Option<&str>,
) -> Option<&'a str> {
    let current = current.filter(|s| !s.is_empty())?;
    let Some(prev) = previous_reap.filter(|s| !s.is_empty()) else {
        return Some(current);
    };
    if current == prev {
        return None;
    }
    if let Some(prefix) = current.strip_suffix(prev) {
        if let Some(base) = prefix.strip_suffix("; ") {
            return (!base.is_empty()).then_some(base);
        }
    }
    Some(current)
}

fn underlying_activity_error(
    inner: &Inner,
    session_key: &str,
    runtime: &SessionRuntime,
) -> Option<String> {
    let reap_diag = if runtime.ssh_alias.is_none() {
        let current_sig = daemon_signature(runtime);
        let current_token = inner
            .managed_local_instance(session_key)
            .filter(|inst| managed_instance_matches_runtime(inst, runtime))
            .map(|inst| inst.instance_token);
        inner
            .matching_reap_diagnostic_entry(session_key, &current_sig, current_token)
            .and_then(|entry| entry.formatted_message())
    } else {
        None
    };
    strip_reap_message(
        runtime.summary.activity.discreet_error.as_deref(),
        reap_diag.as_deref(),
    )
    .map(str::to_string)
}

fn compose_discreet_error(base: Option<&str>, reap_msg: Option<&str>) -> Option<String> {
    match (
        base.filter(|s| !s.is_empty()),
        reap_msg.filter(|s| !s.is_empty()),
    ) {
        (Some(base), Some(reap)) => Some(format!("{base}; {reap}")),
        (Some(base), None) => Some(base.to_string()),
        (None, Some(reap)) => Some(reap.to_string()),
        (None, None) => None,
    }
}

fn apply_reap_diagnostic_update(
    discreet_error: &mut Option<String>,
    update: &ReapDiagnosticUpdate,
) -> bool {
    let base = strip_reap_message(
        discreet_error.as_deref(),
        update.previous_message.as_deref(),
    )
    .map(str::to_string);
    let next = compose_discreet_error(base.as_deref(), update.new_message.as_deref());
    if *discreet_error != next {
        *discreet_error = next;
        true
    } else {
        false
    }
}

async fn surface_reap_diagnostic_on_session(
    inner: &Arc<Inner>,
    session_key: &str,
    daemon_sig: &Option<String>,
    instance_token: u64,
    kind: ReapDiagnosticKind,
    detail: &str,
    unconfirmed_shutdown_detail: Option<&str>,
) {
    let updated = {
        let mut fleet = inner.fleet.lock().await;
        if let Some(rt) = fleet.sessions.get_mut(session_key) {
            if reap_instance_matches_runtime(inner, session_key, daemon_sig, instance_token, rt) {
                let discreet_updated = inner
                    .record_reap_diagnostic(session_key, daemon_sig, instance_token, kind, detail)
                    .is_some_and(|update| {
                        apply_reap_diagnostic_update(
                            &mut rt.summary.activity.discreet_error,
                            &update,
                        )
                    });
                if let Some(shutdown_detail) = unconfirmed_shutdown_detail {
                    rt.summary.archive_risk = ArchiveRiskSummary {
                        requires_double_confirm: true,
                        at_risk_items: vec![format!("shutdown unconfirmed ({shutdown_detail})")],
                    };
                }
                discreet_updated || unconfirmed_shutdown_detail.is_some()
            } else {
                false
            }
        } else {
            false
        }
    };
    if updated {
        inner.emit_sessions_updated().await;
    }
}

async fn clear_resolved_reap_probe_diagnostic(
    inner: &Arc<Inner>,
    session_key: &str,
    daemon_sig: &Option<String>,
    instance_token: u64,
) {
    let updated = {
        let mut fleet = inner.fleet.lock().await;
        let Some(rt) = fleet.sessions.get_mut(session_key) else {
            return;
        };
        if !reap_instance_matches_runtime(inner, session_key, daemon_sig, instance_token, rt) {
            return;
        }
        inner
            .clear_reap_probe_diagnostic(session_key, daemon_sig, instance_token)
            .is_some_and(|update| {
                apply_reap_diagnostic_update(&mut rt.summary.activity.discreet_error, &update)
            })
    };
    if updated {
        inner.emit_sessions_updated().await;
    }
}

struct AutoReapCandidate {
    session_key: String,
    runtime: SessionRuntime,
    daemon_sig: Option<String>,
    managed: ManagedDaemonInstance,
}

async fn sweep_idle_local_daemons(inner: &Arc<Inner>) -> usize {
    if !inner.idle_daemon_auto_reap_enabled {
        return 0;
    }

    let threshold = inner.idle_daemon_reap_threshold;
    let now = std::time::Instant::now();

    let candidates: Vec<AutoReapCandidate> = {
        let fleet = inner.fleet.lock().await;
        let subscribed_keys: HashSet<String> = inner
            .subscriptions
            .lock()
            .map(|subs| subs.subscribed_or_starting_keys())
            .unwrap_or_default();

        let mut out = Vec::new();
        for (key, rt) in &fleet.sessions {
            if rt.ssh_alias.is_some() || rt.summary.lifecycle != SessionLifecycleState::Live {
                continue;
            }
            if fleet.stopping_sessions.contains_key(key)
                || fleet.is_session_reaping(key)
                || inner.is_reap_blocked(key)
                || subscribed_keys.contains(key)
            {
                continue;
            }
            // Restrict automatic shutdown strictly to explicitly Polytome-managed local daemon
            // instances; leave externally discovered daemons completely untouched.
            let Some(managed) = inner
                .managed_local_instance(key)
                .filter(|inst| managed_instance_matches_runtime(inst, rt))
            else {
                inner.clear_reap_tracking(key);
                continue;
            };
            if is_activity_busy(&rt.summary.activity) {
                inner.record_session_busy(key);
                continue;
            }
            let eligible = if let Ok(mut map) = inner.reap_activity.lock() {
                let ts = map.entry(key.clone()).or_insert(SessionReapTimestamps {
                    last_viewed_at: now,
                    last_busy_at: now,
                });
                now.saturating_duration_since(ts.last_viewed_at) >= threshold
                    && now.saturating_duration_since(ts.last_busy_at) >= threshold
            } else {
                false
            };
            if eligible {
                out.push(AutoReapCandidate {
                    session_key: key.clone(),
                    runtime: rt.clone(),
                    daemon_sig: daemon_signature(rt),
                    managed,
                });
            }
        }
        out
    };

    if candidates.is_empty() {
        return 0;
    }

    let mut reaped = 0usize;
    for candidate in candidates {
        let Ok(Ok(connection)) = tokio::time::timeout(
            Duration::from_secs(2),
            connect_runtime(inner, &candidate.runtime),
        )
        .await
        else {
            continue;
        };

        let client = connection.client;
        let _tunnel = connection.tunnel;

        // Pre-reap live verification: query /sync, /state, /jobs (strict), and /tui-attachment
        // right before stopping. Apply a shared deadline individually to each probe so a slow
        // sibling never discards completed wire diagnostics from fast siblings.
        let deadline = tokio::time::Instant::now() + inner.idle_daemon_reap_probe_timeout;
        let (sync_res, state_res, jobs_res, tui_res) = tokio::join!(
            tokio::time::timeout_at(deadline, client.get_sync()),
            tokio::time::timeout_at(deadline, client.get_state()),
            tokio::time::timeout_at(deadline, client.get_jobs_fetched()),
            tokio::time::timeout_at(deadline, client.get_tui_attachment()),
        );

        if let Ok(Ok(sync)) = &sync_res {
            if !inner.bind_or_verify_managed_epoch(
                &candidate.session_key,
                candidate.managed.instance_token,
                &sync.value.daemon_epoch,
            ) {
                continue;
            }

            // Record busy immediately whenever a valid, epoch-matched /sync (or sibling
            // /state or /jobs) observes queued prompts or active work, even if another probe
            // failed, timed out, or carried unknown wire fields.
            let observed_busy = sync
                .value
                .turn
                .as_ref()
                .is_some_and(|t| t.phase != "idle")
                || !sync.value.interrogatives.is_empty()
                || !sync.value.queue.items.is_empty()
                || sync.value.jobs.iter().any(|job| job_is_active(&job.status))
                || matches!(
                    &state_res,
                    Ok(Ok(state))
                        if state.value.turn_in_flight
                            || !state.value.pending_interrogatives.is_empty()
                )
                || matches!(
                    &jobs_res,
                    Ok(Ok(jobs)) if jobs.value.iter().any(|job| job_is_active(&job.status))
                );
            if observed_busy {
                inner.record_session_busy(&candidate.session_key);
            }
        }

        // Affirmative evidence of idleness required: collect sanitized, detailed wire
        // diagnostics from every probe independently before failing closed on any probe error.
        let mut wire_diagnostics: Vec<String> = Vec::new();
        let mut probe_errors: Vec<String> = Vec::new();
        let mut collect_probe =
            |endpoint: &str,
             probe: Result<
                Result<&[pt_wire::UnknownWireDiagnostic], &ClientError>,
                &tokio::time::error::Elapsed,
            >| match probe {
                Ok(Ok(diags)) => {
                    for diag in diags {
                        wire_diagnostics.push(format_unknown_wire_diagnostic(endpoint, diag));
                    }
                }
                Ok(Err(err)) => {
                    if matches!(err, ClientError::Decode(_)) {
                        wire_diagnostics.push(format_reap_probe_error(endpoint, err));
                    } else {
                        probe_errors.push(format_reap_probe_error(endpoint, err));
                    }
                }
                Err(_) => {
                    probe_errors.push(format!("{endpoint} (timeout)"));
                }
            };

        collect_probe(
            "/sync",
            sync_res
                .as_ref()
                .map(|res| res.as_ref().map(|f| f.diagnostics.as_slice())),
        );
        collect_probe(
            "/state",
            state_res
                .as_ref()
                .map(|res| res.as_ref().map(|f| f.diagnostics.as_slice())),
        );
        collect_probe(
            "/jobs",
            jobs_res
                .as_ref()
                .map(|res| res.as_ref().map(|f| f.diagnostics.as_slice())),
        );
        collect_probe(
            "/tui-attachment",
            tui_res
                .as_ref()
                .map(|res| res.as_ref().map(|f| f.diagnostics.as_slice())),
        );

        if let Ok(Ok(tui_attachment)) = &tui_res {
            if !tui_attachment.value.unknown_fields.is_empty() {
                let reported_fields: HashSet<&str> = tui_attachment
                    .diagnostics
                    .iter()
                    .flat_map(|d| d.unhandled_field_paths.iter().map(String::as_str))
                    .collect();
                let extra_fields: Vec<String> = tui_attachment
                    .value
                    .unknown_fields
                    .keys()
                    .filter(|k| !reported_fields.contains(k.as_str()))
                    .map(|k| sanitize_reap_field_path(k))
                    .collect();
                if !extra_fields.is_empty() {
                    wire_diagnostics.push(format!(
                        "/tui-attachment (unhandled_fields, fields=[{}])",
                        extra_fields.join(", ")
                    ));
                }
            }
        }

        if !wire_diagnostics.is_empty() {
            let mut details = wire_diagnostics;
            details.extend(probe_errors);
            let detail = format!(
                "idle auto-reap skipped: wire diagnostic on {}",
                details.join("; ")
            );
            surface_reap_diagnostic_on_session(
                inner,
                &candidate.session_key,
                &candidate.daemon_sig,
                candidate.managed.instance_token,
                ReapDiagnosticKind::Probe,
                &detail,
                None,
            )
            .await;
            continue;
        }

        let (Ok(Ok(sync)), Ok(Ok(state)), Ok(Ok(jobs)), Ok(Ok(tui_attachment))) =
            (sync_res, state_res, jobs_res, tui_res)
        else {
            if !probe_errors.is_empty() {
                let detail = format!(
                    "idle auto-reap skipped: pre-reap probe error on {}",
                    probe_errors.join("; ")
                );
                surface_reap_diagnostic_on_session(
                    inner,
                    &candidate.session_key,
                    &candidate.daemon_sig,
                    candidate.managed.instance_token,
                    ReapDiagnosticKind::Probe,
                    &detail,
                    None,
                )
                .await;
            }
            continue;
        };

        // Cross-check /sync, /state, and /jobs for active work and require every job/service
        // to have a known terminal status before allowing termination.
        let turn_in_flight = state.value.turn_in_flight
            || sync
                .value
                .turn
                .as_ref()
                .is_some_and(|t| t.phase != "idle");
        let waiting_interrogative =
            !sync.value.interrogatives.is_empty() || !state.value.pending_interrogatives.is_empty();
        let has_queued_inputs = !sync.value.queue.items.is_empty();

        let mut has_active_job = false;
        let mut unknown_job_statuses: Vec<String> = Vec::new();
        for job in &jobs.value {
            if job_is_active(&job.status) {
                has_active_job = true;
            } else if !job_status_is_terminal(&job.status)
                && !unknown_job_statuses.contains(&job.status)
            {
                unknown_job_statuses.push(job.status.clone());
            }
        }
        for job in &sync.value.jobs {
            if job_is_active(&job.status) {
                has_active_job = true;
            } else if !job_status_is_terminal(&job.status)
                && !unknown_job_statuses.contains(&job.status)
            {
                unknown_job_statuses.push(job.status.clone());
            }
        }

        if !unknown_job_statuses.is_empty() {
            let detail = format!(
                "idle auto-reap skipped: unrecognized non-terminal job status ({})",
                unknown_job_statuses.join(", ")
            );
            surface_reap_diagnostic_on_session(
                inner,
                &candidate.session_key,
                &candidate.daemon_sig,
                candidate.managed.instance_token,
                ReapDiagnosticKind::Probe,
                &detail,
                None,
            )
            .await;
            continue;
        }

        // All four pre-reap probes succeeded cleanly for this instance; retire any transient
        // probe diagnostic even if the daemon stays alive due to activity or an attached TUI.
        clear_resolved_reap_probe_diagnostic(
            inner,
            &candidate.session_key,
            &candidate.daemon_sig,
            candidate.managed.instance_token,
        )
        .await;

        if turn_in_flight || waiting_interrogative || has_active_job || has_queued_inputs {
            inner.record_session_busy(&candidate.session_key);
            continue;
        }
        if tui_attachment.value.active.is_some() {
            continue;
        }

        #[cfg(test)]
        {
            let hook = inner
                .test_reap_before_reserve
                .lock()
                .ok()
                .and_then(|slot| slot.clone());
            if let Some(hook) = hook {
                hook(&candidate.session_key).await;
            }
        }

        // Atomically re-check subscription, managed identity (token + epoch), and fleet state,
        // and reserve `reaping_sessions` under `fleet -> subscriptions` so local subscribe,
        // resume, and archive calls coordinate with this stop instead of racing it.
        let probed_epoch = sync.value.daemon_epoch.clone();
        let resolution_tx = {
            let mut fleet = inner.fleet.lock().await;
            let subscribed_now = inner
                .subscriptions
                .lock()
                .map(|subs| subs.subscribed_or_starting_keys().contains(&candidate.session_key))
                .unwrap_or(true);
            let same_live = fleet
                .sessions
                .get(&candidate.session_key)
                .is_some_and(|rt| {
                    daemon_signature(rt) == candidate.daemon_sig
                        && !is_activity_busy(&rt.summary.activity)
                        && inner
                            .managed_local_instance(&candidate.session_key)
                            .is_some_and(|inst| {
                                inst.instance_token == candidate.managed.instance_token
                                    && inst.daemon_epoch.as_deref() == Some(probed_epoch.as_str())
                                    && managed_instance_matches_runtime(&inst, rt)
                            })
                });
            let not_stopping = !fleet.stopping_sessions.contains_key(&candidate.session_key)
                && !fleet.is_session_reaping(&candidate.session_key)
                && !inner.is_reap_blocked(&candidate.session_key);
            let check_now = std::time::Instant::now();
            let timestamps_ok = inner
                .reap_activity
                .lock()
                .ok()
                .and_then(|map| map.get(&candidate.session_key).copied())
                .is_some_and(|ts| {
                    check_now.saturating_duration_since(ts.last_viewed_at) >= threshold
                        && check_now.saturating_duration_since(ts.last_busy_at) >= threshold
                });
            if !subscribed_now && same_live && not_stopping && timestamps_ok {
                let (tx, _) = tokio::sync::watch::channel(false);
                fleet
                    .reaping_sessions
                    .insert(candidate.session_key.clone(), tx.clone());
                Some(tx)
            } else {
                None
            }
        };

        let Some(resolution_tx) = resolution_tx else {
            continue;
        };
        let mut resolution_guard = TerminationResolutionGuard::new(resolution_tx);

        #[cfg(test)]
        {
            let hook = inner
                .test_reap_after_reservation
                .lock()
                .ok()
                .and_then(|slot| slot.clone());
            if let Some(hook) = hook {
                hook(&candidate.session_key).await;
            }
        }

        // Gracefully request `/terminate` and verify exit of the same local daemon instance
        // (HTTP + PID/host presence) without escalating to forced SIGKILL.
        let probe_inner = inner.clone();
        let probe_runtime = candidate.runtime.clone();
        let decision = terminate_and_verify_daemon(
            Ok(Some(&client)),
            true,
            DEFAULT_IDLE_DAEMON_REAP_VERIFY_TIMEOUT,
            move || {
                let inner = probe_inner.clone();
                let runtime = probe_runtime.clone();
                async move { probe_runtime_presence(&inner, &runtime).await }
            },
        )
        .await;

        match decision {
            ArchiveDecision::ArchivedStopped => {
                inner.retire_managed_local_daemon_if_token(
                    &candidate.session_key,
                    candidate.managed.instance_token,
                );
                inner.clear_reap_tracking(&candidate.session_key);
                inner.clear_reap_diagnostic(&candidate.session_key);
                {
                    let mut fleet = inner.fleet.lock().await;
                    if let Some(rt) = fleet.sessions.get_mut(&candidate.session_key) {
                        if daemon_signature(rt) == candidate.daemon_sig {
                            rt.summary.lifecycle = SessionLifecycleState::Stopped;
                            rt.record = None;
                            rt.summary.activity.turn_in_flight = false;
                            rt.summary.activity.active_job_count = 0;
                            rt.summary.activity.active_service_count = 0;
                            rt.summary.activity.waiting_interrogative = None;
                            fleet.bump_runtime_gen(&candidate.session_key);
                        }
                    }
                    fleet.reaping_sessions.remove(&candidate.session_key);
                }
                resolution_guard.resolve();
                reaped += 1;
            }
            ArchiveDecision::StopNotConfirmed { outcome, detail } => {
                let label = match outcome {
                    ArchiveStopOutcome::StopFailed => "failed",
                    ArchiveStopOutcome::StopUncertain => "uncertain",
                    _ => "unconfirmed",
                };
                let message = format!("idle auto-reap {label}: {detail}");
                let updated = {
                    let mut fleet = inner.fleet.lock().await;
                    let matched = if let Some(rt) = fleet.sessions.get_mut(&candidate.session_key) {
                        if reap_instance_matches_runtime(
                            inner,
                            &candidate.session_key,
                            &candidate.daemon_sig,
                            candidate.managed.instance_token,
                            rt,
                        ) {
                            inner.record_session_busy(&candidate.session_key);
                            if let Some(update) = inner.record_reap_diagnostic(
                                &candidate.session_key,
                                &candidate.daemon_sig,
                                candidate.managed.instance_token,
                                ReapDiagnosticKind::UnconfirmedShutdown,
                                &message,
                            ) {
                                apply_reap_diagnostic_update(
                                    &mut rt.summary.activity.discreet_error,
                                    &update,
                                );
                            } else {
                                rt.summary.activity.discreet_error = compose_discreet_error(
                                    rt.summary.activity.discreet_error.as_deref(),
                                    Some(message.as_str()),
                                );
                            }
                            rt.summary.archive_risk = ArchiveRiskSummary {
                                requires_double_confirm: true,
                                at_risk_items: vec![format!("shutdown unconfirmed ({detail})")],
                            };
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    };
                    fleet.reaping_sessions.remove(&candidate.session_key);
                    matched
                };
                resolution_guard.resolve();
                if updated {
                    inner.emit_sessions_updated().await;
                }
            }
            ArchiveDecision::RejectUnconfirmed { discreet_error, .. } => {
                let detail = discreet_error
                    .unwrap_or_else(|| "daemon shutdown could not be confirmed".to_string());
                let message = format!("idle auto-reap unconfirmed: {detail}");
                let updated = {
                    let mut fleet = inner.fleet.lock().await;
                    let matched = if let Some(rt) = fleet.sessions.get_mut(&candidate.session_key) {
                        if reap_instance_matches_runtime(
                            inner,
                            &candidate.session_key,
                            &candidate.daemon_sig,
                            candidate.managed.instance_token,
                            rt,
                        ) {
                            inner.record_session_busy(&candidate.session_key);
                            if let Some(update) = inner.record_reap_diagnostic(
                                &candidate.session_key,
                                &candidate.daemon_sig,
                                candidate.managed.instance_token,
                                ReapDiagnosticKind::UnconfirmedShutdown,
                                &message,
                            ) {
                                apply_reap_diagnostic_update(
                                    &mut rt.summary.activity.discreet_error,
                                    &update,
                                );
                            } else {
                                rt.summary.activity.discreet_error = compose_discreet_error(
                                    rt.summary.activity.discreet_error.as_deref(),
                                    Some(message.as_str()),
                                );
                            }
                            rt.summary.archive_risk = ArchiveRiskSummary {
                                requires_double_confirm: true,
                                at_risk_items: vec![format!("shutdown unconfirmed ({detail})")],
                            };
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    };
                    fleet.reaping_sessions.remove(&candidate.session_key);
                    matched
                };
                resolution_guard.resolve();
                if updated {
                    inner.emit_sessions_updated().await;
                }
            }
        }
    }

    if reaped > 0 {
        let _ = refresh_local_fleet(inner, true).await;
    }

    reaped
}

enum DiscoveryScope {
    Local {
        scan_gen: u64,
        eligible_at_scan_start: HashMap<String, SessionIdentity>,
        complete: bool,
        unreadable_keys: HashSet<String>,
    },
    Ssh {
        scan_gen: u64,
        eligible_at_scan_start: HashMap<String, SessionIdentity>,
        configured_aliases: HashSet<String>,
        successful_aliases: Vec<String>,
    },
}

struct ScopeCommitResult {
    poll_targets: Vec<BackgroundPollTarget>,
    removed_keys: Vec<String>,
    changed_sessions: bool,
    changed_hosts: bool,
}

async fn commit_scope_and_collect_polls(
    inner: &Arc<Inner>,
    scope: DiscoveryScope,
    discovered: Vec<SessionRuntime>,
    ssh_host_summaries: Option<Vec<HostSummary>>,
) -> ScopeCommitResult {
    let mut fleet = inner.fleet.lock().await;
    match &scope {
        DiscoveryScope::Local { scan_gen, .. } => {
            if *scan_gen <= fleet.committed_local_scan_gen {
                return ScopeCommitResult {
                    poll_targets: Vec::new(),
                    removed_keys: Vec::new(),
                    changed_sessions: false,
                    changed_hosts: false,
                };
            }
            fleet.committed_local_scan_gen = *scan_gen;
        }
        DiscoveryScope::Ssh { scan_gen, .. } => {
            if *scan_gen <= fleet.committed_ssh_scan_gen {
                return ScopeCommitResult {
                    poll_targets: Vec::new(),
                    removed_keys: Vec::new(),
                    changed_sessions: false,
                    changed_hosts: false,
                };
            }
            fleet.committed_ssh_scan_gen = *scan_gen;
        }
    }
    let old_sessions = fleet.sessions_vec();
    let old_hosts = fleet.hosts.clone();

    let membership_snap = if let Ok(mut m) = inner.membership.lock() {
        let _ = m.flush_if_dirty();
        m.snapshot().clone()
    } else {
        Default::default()
    };

    let mut removed_keys: Vec<String> = Vec::new();
    let mut invalidated_subscription_keys: Vec<(String, SessionIdentity)> = Vec::new();
    let mut admitted_keys: Vec<String> = Vec::new();
    let discovered_keys: HashSet<String> = discovered
        .iter()
        .map(|runtime| runtime.summary.session_key.clone())
        .collect();

    match &scope {
        DiscoveryScope::Local {
            eligible_at_scan_start,
            complete,
            unreadable_keys,
            ..
        } => {
            if *complete {
                let recent_archived_keys: HashSet<String> = fleet
                    .archived_recent
                    .iter()
                    .map(|entry| entry.session_key.clone())
                    .collect();
                let remove: Vec<String> = fleet
                    .sessions
                    .iter()
                    .filter(|(key, runtime)| {
                        runtime.ssh_alias.is_none()
                            && !discovered_keys.contains(*key)
                            && !unreadable_keys.contains(*key)
                            && !recent_archived_keys.contains(*key)
                            && eligible_at_scan_start
                                .get(*key)
                                .is_some_and(|expected| {
                                    fleet.session_identity(key).as_ref() == Some(expected)
                                })
                    })
                    .map(|(key, _)| key.clone())
                    .collect();
                for key in remove {
                    fleet.remove_session(&key);
                    removed_keys.push(key);
                }
            }
        }
        DiscoveryScope::Ssh {
            eligible_at_scan_start,
            configured_aliases,
            successful_aliases,
            ..
        } => {
            let configured_removed: Vec<String> = fleet
                .sessions
                .iter()
                .filter_map(|(key, runtime)| {
                    runtime
                        .ssh_alias
                        .as_ref()
                        .filter(|alias| !configured_aliases.contains(alias.as_str()))
                        .filter(|_| {
                            eligible_at_scan_start
                                .get(key)
                                .is_some_and(|expected| {
                                    fleet.session_identity(key).as_ref() == Some(expected)
                                })
                        })
                        .map(|_| key.clone())
                })
                .collect();
            for key in configured_removed {
                fleet.remove_session(&key);
                removed_keys.push(key);
            }
            let recent_archived_keys: HashSet<String> = fleet
                .archived_recent
                .iter()
                .map(|entry| entry.session_key.clone())
                .collect();
            for alias in successful_aliases {
                let remove: Vec<String> = fleet
                    .sessions
                    .iter()
                    .filter(|(key, runtime)| {
                        runtime.ssh_alias.as_deref() == Some(alias.as_str())
                            && !discovered_keys.contains(*key)
                            && !recent_archived_keys.contains(*key)
                            && eligible_at_scan_start
                                .get(*key)
                                .is_some_and(|expected| {
                                    fleet.session_identity(key).as_ref() == Some(expected)
                                })
                    })
                    .map(|(key, _)| key.clone())
                    .collect();
                for key in remove {
                    fleet.remove_session(&key);
                    removed_keys.push(key);
                }
            }
        }
    }

    let eligible_at_scan_start = match &scope {
        DiscoveryScope::Local {
            eligible_at_scan_start,
            ..
        }
        | DiscoveryScope::Ssh {
            eligible_at_scan_start,
            ..
        } => eligible_at_scan_start,
    };

    for runtime in discovered {
        let key = runtime.summary.session_key.clone();
        let is_live = runtime.summary.lifecycle == SessionLifecycleState::Live;
        let sig = daemon_signature(&runtime);

        if fleet.stopping_sessions.contains_key(&key) || fleet.is_session_reaping(&key) {
            continue;
        }

        // Reject stale merges when a session was registered or replaced mid-scan.
        if fleet.sessions.contains_key(&key) {
            let matches_scan_start = eligible_at_scan_start
                .get(&key)
                .is_some_and(|expected| fleet.session_identity(&key).as_ref() == Some(expected));
            if !matches_scan_start {
                continue;
            }
        }

        let mut re_admitting_archived = false;
        if let Some(arch) = membership_snap.archived.get(&key) {
            let externally_relaunched =
                is_live && sig.is_some() && sig != arch.archived_daemon_signature;
            if !externally_relaunched {
                continue;
            }
            fleet.purge_archived_recent_for_key(&key);
            inner.pty.unarchive_session(&key);
            re_admitting_archived = true;
        } else if fleet.archived_recent.iter().any(|e| e.session_key == key) {
            continue;
        }

        let in_working_set =
            membership_snap.working_set.contains(&key) || fleet.sessions.contains_key(&key);
        if !is_live && !in_working_set {
            continue;
        }

        if re_admitting_archived || !membership_snap.working_set.contains(&key) {
            admitted_keys.push(key.clone());
        }
        if let Some(invalidated) = fleet.upsert_session_checking_identity(key, runtime, true) {
            invalidated_subscription_keys.push(invalidated);
        }
    }

    let existing_keys: HashSet<String> = fleet.sessions.keys().cloned().collect();
    fleet.order.retain(|key| existing_keys.contains(key));
    if let Some(mut ssh_hosts) = ssh_host_summaries {
        let mut combined = vec![local_host_summary()];
        combined.append(&mut ssh_hosts);
        fleet.hosts = combined;
    } else if matches!(scope, DiscoveryScope::Local { .. }) && fleet.ssh_hosts.is_empty() {
        fleet.hosts = vec![local_host_summary()];
    }

    // Commit membership updates WHILE holding `fleet` lock, BEFORE awaiting any background polls,
    // so a concurrent `archive_session` during poll wait can never be overwritten by stale batch data.
    if !admitted_keys.is_empty() || !removed_keys.is_empty() {
        if let Ok(mut membership) = inner.membership.lock() {
            let _ = membership.apply_batch_updates(&admitted_keys, &removed_keys, &fleet.order);
        }
    }

    let invalidated_keys: HashSet<String> = invalidated_subscription_keys
        .iter()
        .map(|(k, _)| k.clone())
        .collect();

    // Claim all subscription reconciliations atomically under `fleet -> subscriptions`
    // BEFORE releasing `fleet` or yielding, so caller cancellation cannot lose invalidations
    // and newly claimed `Starting` slots are visible to `subscribed_or_starting_keys()`.
    let reconcile_actions =
        claim_reconcile_actions(inner, &fleet, invalidated_subscription_keys);

    let subscribed_keys: HashSet<String> = inner
        .subscriptions
        .lock()
        .map(|subs| subs.subscribed_or_starting_keys())
        .unwrap_or_default();

    if matches!(scope, DiscoveryScope::Local { complete: true, .. }) {
        inner.reconcile_managed_local_daemons(&fleet);
    }
    let is_local_scope = matches!(scope, DiscoveryScope::Local { .. });
    if is_local_scope {
        for key in &removed_keys {
            inner.clear_reap_tracking(key);
            inner.clear_reap_diagnostic(key);
        }
        for (key, rt) in &mut fleet.sessions {
            if rt.ssh_alias.is_some() {
                continue;
            }
            let managed_live = if rt.summary.lifecycle == SessionLifecycleState::Live {
                inner
                    .managed_local_instance(key)
                    .filter(|inst| managed_instance_matches_runtime(inst, rt))
            } else {
                None
            };
            if let Some(inst) = managed_live {
                let current_sig = daemon_signature(rt);
                inner.ensure_live_reap_tracking(key, invalidated_keys.contains(key));
                inner.clear_reap_diagnostic_if_mismatched(
                    key,
                    &current_sig,
                    inst.instance_token,
                );
                if let Some(reap_diag) = inner
                    .matching_reap_diagnostic_entry(key, &current_sig, Some(inst.instance_token))
                    .and_then(|entry| entry.formatted_message())
                {
                    let base = strip_reap_message(
                        rt.summary.activity.discreet_error.as_deref(),
                        Some(reap_diag.as_str()),
                    )
                    .map(str::to_string);
                    rt.summary.activity.discreet_error =
                        compose_discreet_error(base.as_deref(), Some(reap_diag.as_str()));
                }
                if is_activity_busy(&rt.summary.activity) {
                    inner.record_session_busy(key);
                }
            } else {
                inner.clear_reap_tracking(key);
                inner.clear_reap_diagnostic(key);
            }
        }
    }
    let ordered_keys: Vec<String> = fleet.order.clone();
    let mut poll_targets = Vec::new();
    for key in &ordered_keys {
        if subscribed_keys.contains(key) || fleet.is_session_reaping(key) {
            continue;
        }
        let Some(rt) = fleet.sessions.get(key).cloned() else {
            continue;
        };
        if rt.ssh_alias.is_none() != is_local_scope {
            continue;
        }
        if rt.summary.lifecycle != SessionLifecycleState::Live {
            continue;
        }
        let Some(identity) = fleet.session_identity(key) else {
            continue;
        };
        let managed_token = if rt.ssh_alias.is_none() {
            inner
                .managed_local_instance(key)
                .filter(|inst| {
                    rt.summary.session_id == inst.session_id
                        && rt.record.as_ref().and_then(|r| r.pid) == inst.pid
                        && rt.record.as_ref().and_then(|r| r.port) == inst.port
                })
                .map(|inst| inst.instance_token)
        } else {
            None
        };
        let tracker = fleet.bg_trackers.get(key).cloned().unwrap_or_default();
        let poll_gen = fleet.next_poll_gen();
        poll_targets.push(BackgroundPollTarget {
            runtime: rt,
            tracker,
            managed_token,
            identity,
            poll_gen,
        });
    }

    let new_sessions = fleet.sessions_vec();
    let result = ScopeCommitResult {
        poll_targets,
        removed_keys,
        changed_sessions: new_sessions != old_sessions,
        changed_hosts: fleet.hosts != old_hosts,
    };
    drop(fleet);
    dispatch_reconcile_actions(inner, reconcile_actions);
    result
}

async fn run_polls_and_apply(
    inner: &Arc<Inner>,
    poll_targets: Vec<BackgroundPollTarget>,
) -> bool {
    if poll_targets.is_empty() {
        return false;
    }
    let mut poll_outcomes = Vec::new();
    let mut join_set = JoinSet::new();
    for target in poll_targets {
        let inner_clone = inner.clone();
        join_set.spawn(async move { poll_single_unsubscribed_session(inner_clone, target).await });
    }
    while let Some(res) = join_set.join_next().await {
        if let Ok(Some(outcome)) = res {
            poll_outcomes.push(outcome);
        }
    }
    if poll_outcomes.is_empty() {
        return false;
    }
    let mut fleet = inner.fleet.lock().await;
    let old_sessions = fleet.sessions_vec();
    let subscribed_now: HashSet<String> = inner
        .subscriptions
        .lock()
        .map(|subs| subs.subscribed_or_starting_keys())
        .unwrap_or_default();

    for outcome in poll_outcomes {
        if subscribed_now.contains(&outcome.session_key) {
            continue;
        }
        if fleet.session_identity(&outcome.session_key).as_ref() != Some(&outcome.identity) {
            continue;
        }
        if fleet
            .applied_poll_gens
            .get(&outcome.session_key)
            .is_some_and(|applied| outcome.poll_gen <= *applied)
        {
            continue;
        }
        let mut updated = false;
        if let Some(rt) = fleet.sessions.get_mut(&outcome.session_key) {
            updated = true;
            if rt.summary.lifecycle == SessionLifecycleState::Live {
                if let Some(title) = outcome.title {
                    rt.summary.title = title;
                }
                if let Some(starred) = outcome.starred {
                    rt.summary.starred = starred;
                }
                if let Some(latest_fyi) = outcome.latest_fyi {
                    rt.summary.latest_fyi = latest_fyi;
                }
                rt.summary.last_user_prompt_at_ms = rt
                    .summary
                    .last_user_prompt_at_ms
                    .max(outcome.tracker.last_user_prompt_at_ms);
                rt.summary.last_active_at_ms =
                    max_optional_u64(rt.summary.last_active_at_ms, outcome.last_active_at_ms);
                rt.acknowledged_error = outcome
                    .tracker
                    .activity
                    .acknowledged_error()
                    .map(str::to_string);
                // Keep the archive failure actionable until the operator retries, even when
                // background summary polls succeed against the still-running daemon.
                let unconfirmed_items: Vec<String> = rt
                    .summary
                    .archive_risk
                    .at_risk_items
                    .iter()
                    .filter(|item| item.starts_with("shutdown unconfirmed ("))
                    .cloned()
                    .collect();
                let current_sig = daemon_signature(rt);
                let current_token = inner
                    .managed_local_instance(&outcome.session_key)
                    .filter(|inst| managed_instance_matches_runtime(inst, rt))
                    .map(|inst| inst.instance_token);
                let reap_entry = inner.matching_reap_diagnostic_entry(
                    &outcome.session_key,
                    &current_sig,
                    current_token,
                );
                let reap_diag = reap_entry
                    .as_ref()
                    .and_then(ReapDiagnosticEntry::formatted_message);
                let has_reap_shutdown_warning = reap_entry
                    .as_ref()
                    .is_some_and(|entry| entry.shutdown_warning.is_some());
                let previous_base_error = strip_reap_message(
                    rt.summary.activity.discreet_error.as_deref(),
                    reap_diag.as_deref(),
                )
                .map(str::to_string);
                if is_activity_busy(&outcome.activity) {
                    inner.record_session_busy(&outcome.session_key);
                }
                rt.summary.activity = outcome.activity;
                rt.summary.archive_risk = outcome.archive_risk;
                if !unconfirmed_items.is_empty() {
                    if rt.summary.activity.discreet_error.is_none() && !has_reap_shutdown_warning {
                        rt.summary.activity.discreet_error = previous_base_error;
                    }
                    rt.summary.archive_risk.requires_double_confirm = true;
                    for item in unconfirmed_items {
                        if !rt.summary.archive_risk.at_risk_items.contains(&item) {
                            rt.summary.archive_risk.at_risk_items.push(item);
                        }
                    }
                }
                rt.summary.activity.discreet_error = compose_discreet_error(
                    rt.summary.activity.discreet_error.as_deref(),
                    reap_diag.as_deref(),
                );
            }
        }
        if updated {
            fleet
                .applied_poll_gens
                .insert(outcome.session_key.clone(), outcome.poll_gen);
            fleet
                .bg_trackers
                .insert(outcome.session_key, outcome.tracker);
        }
    }
    let new_sessions = fleet.sessions_vec();
    new_sessions != old_sessions
}

async fn refresh_local_fleet(inner: &Arc<Inner>, emit_changes: bool) -> Result<(), RpcError> {
    let (scan_gen, eligible_at_scan_start, tracked_local_ids) = {
        let mut fleet = inner.fleet.lock().await;
        let (scan_gen, eligible) = fleet.begin_local_scan();
        let membership_snap = inner
            .membership
            .lock()
            .map(|m| m.snapshot().clone())
            .unwrap_or_default();
        let mut local_ids: HashSet<String> = membership_snap
            .working_set
            .iter()
            .filter_map(|key| key.strip_prefix("local:").map(str::to_string))
            .collect();
        for key in fleet.sessions.keys() {
            if let Some(id) = key.strip_prefix("local:") {
                local_ids.insert(id.to_string());
            }
        }
        (scan_gen, eligible, local_ids)
    };

    let (local_complete, unreadable_local_keys, local_discovered) =
        match inner
            .local
            .discover_active_and_tracked_report(&tracked_local_ids)
            .await
        {
            Ok(report) => {
                let unreadable_keys = report
                    .unreadable_session_ids
                    .into_iter()
                    .map(|id| format!("local:{id}"))
                    .collect();
                (
                    report.complete,
                    unreadable_keys,
                    report.sessions.into_iter().map(runtime_from_local).collect(),
                )
            }
            Err(_) => (false, HashSet::new(), Vec::new()),
        };

    #[cfg(test)]
    {
        let hook = inner
            .test_after_local_discovery_scan
            .lock()
            .ok()
            .and_then(|slot| slot.clone());
        if let Some(hook) = hook {
            hook().await;
        }
    }

    let local_commit = commit_scope_and_collect_polls(
        inner,
        DiscoveryScope::Local {
            scan_gen,
            eligible_at_scan_start,
            complete: local_complete,
            unreadable_keys: unreadable_local_keys,
        },
        local_discovered,
        None,
    )
    .await;
    for key in local_commit.removed_keys {
        stop_subscription(inner, &key);
    }
    let local_poll_changed = run_polls_and_apply(inner, local_commit.poll_targets).await;
    if (local_commit.changed_sessions || local_poll_changed)
        && inner.auto_reload.has_any_active_dirty()
    {
        inner.auto_reload.notify_wake();
    }
    if emit_changes {
        if local_commit.changed_hosts {
            inner.emit_hosts_updated().await;
        }
        if local_commit.changed_sessions || local_poll_changed {
            inner.emit_sessions_updated().await;
        }
    }
    Ok(())
}

async fn refresh_ssh_fleet(inner: &Arc<Inner>, emit_changes: bool) -> Result<(), RpcError> {
    let (scan_gen, eligible_at_scan_start, ssh_configs, tracked_by_ssh) = {
        let mut fleet = inner.fleet.lock().await;
        let (scan_gen, eligible) = fleet.begin_ssh_scan();
        let membership_snap = inner
            .membership
            .lock()
            .map(|m| m.snapshot().clone())
            .unwrap_or_default();
        let mut by_ssh: HashMap<String, HashSet<String>> = HashMap::new();
        for key in &membership_snap.working_set {
            if let Some(rest) = key.strip_prefix("ssh:") {
                if let Some((alias, sid)) = rest.split_once(':') {
                    by_ssh
                        .entry(alias.to_string())
                        .or_default()
                        .insert(sid.to_string());
                }
            }
        }
        for rt in fleet.sessions.values() {
            if let Some(alias) = &rt.ssh_alias {
                by_ssh
                    .entry(alias.clone())
                    .or_default()
                    .insert(rt.summary.session_id.clone());
            }
        }
        (scan_gen, eligible, fleet.ssh_hosts.clone(), by_ssh)
    };

    let configured_aliases: HashSet<String> = ssh_configs
        .iter()
        .map(|config| config.alias.clone())
        .collect();
    let ordered_aliases: Vec<String> = ssh_configs
        .iter()
        .map(|config| config.alias.clone())
        .collect();
    let mut ssh_join = JoinSet::new();
    for config in ssh_configs {
        let runner = inner.ssh_runner.clone();
        let tracked = tracked_by_ssh.get(&config.alias).cloned().unwrap_or_default();
        ssh_join.spawn(async move {
            let alias = config.alias.clone();
            let provider = SshHostProvider::new(config, runner);
            let result = match tokio::time::timeout(
                Duration::from_secs(5),
                provider.discover_active_and_tracked(&tracked),
            )
            .await
            {
                Ok(result) => result,
                Err(_) => Err(FleetError::Timeout(format!(
                    "remote discovery on {alias} timed out"
                ))),
            };
            (alias, result)
        });
    }

    let mut ssh_results: HashMap<String, Result<Vec<SshDiscoveredSession>, FleetError>> =
        HashMap::new();
    while let Some(joined) = ssh_join.join_next().await {
        if let Ok((alias, res)) = joined {
            ssh_results.insert(alias, res);
        }
    }

    let mut ssh_discovered = Vec::new();
    let mut successful_aliases = Vec::new();
    let mut ssh_host_summaries = Vec::new();
    for alias in ordered_aliases {
        match ssh_results.remove(&alias) {
            Some(Ok(sessions)) => {
                successful_aliases.push(alias.clone());
                ssh_discovered.extend(sessions.into_iter().map(runtime_from_ssh));
                ssh_host_summaries.push(host_summary_for(
                    &alias,
                    HostConnectionState::Connected,
                    None,
                ));
            }
            Some(Err(error)) => {
                ssh_host_summaries.push(host_summary_for(
                    &alias,
                    HostConnectionState::Error,
                    Some(error.to_string()),
                ));
            }
            None => {}
        }
    }

    let ssh_commit = commit_scope_and_collect_polls(
        inner,
        DiscoveryScope::Ssh {
            scan_gen,
            eligible_at_scan_start,
            configured_aliases,
            successful_aliases,
        },
        ssh_discovered,
        Some(ssh_host_summaries),
    )
    .await;
    for key in ssh_commit.removed_keys {
        stop_subscription(inner, &key);
    }
    let ssh_poll_changed = run_polls_and_apply(inner, ssh_commit.poll_targets).await;
    if emit_changes {
        if ssh_commit.changed_hosts {
            inner.emit_hosts_updated().await;
        }
        if ssh_commit.changed_sessions || ssh_poll_changed {
            inner.emit_sessions_updated().await;
        }
    }
    Ok(())
}

async fn refresh_fleet(inner: &Arc<Inner>, emit_changes: bool) -> Result<(), RpcError> {
    refresh_local_fleet(inner, emit_changes).await?;
    refresh_ssh_fleet(inner, emit_changes).await
}

fn stop_entry_returning_seed(entry: SubscriptionEntry) -> BackgroundTracker {
    entry.task.abort();
    let handoff = entry.subscriber.handoff_snapshot();
    BackgroundTracker {
        initialized: true,
        last_user_prompt_at_ms: None,
        last_cursor: handoff.cursor,
        last_daemon_epoch: (!handoff.daemon_epoch.is_empty()).then_some(handoff.daemon_epoch),
        history_offset: handoff.history_offset,
        processed_high_water_items: handoff.history_offset,
        last_raw_index: handoff.last_raw_index,
        initial_baseline_total_items: None,
        history_tail_incomplete: false,
        history_next_page: None,
        history_scan_offset: 0,
        history_scan_epoch: None,
        history_scan_total_items: None,
        processed_item_fingerprints: handoff.history_item_fingerprints,
        activity: handoff.activity_machine,
        last_summary_fp: None,
    }
}

fn stop_subscription_returning_seed(
    inner: &Inner,
    session_key: &str,
) -> Option<BackgroundTracker> {
    let entry = match inner.subscriptions.lock() {
        Ok(mut subscriptions) => subscriptions.unconditional_shutdown(session_key),
        Err(_) => None,
    }?;
    Some(stop_entry_returning_seed(entry))
}

fn stop_subscription(inner: &Inner, session_key: &str) {
    let _ = stop_subscription_returning_seed(inner, session_key);
}

const RESUBSCRIBE_RETRY_BASE: Duration = Duration::from_millis(100);
const RESUBSCRIBE_RETRY_MAX: Duration = Duration::from_secs(5);
const RESUBSCRIBE_MAX_ATTEMPTS: u32 = 6;

fn resubscribe_retry_backoff(attempt: u32) -> Duration {
    let shift = attempt.saturating_sub(1).min(6);
    RESUBSCRIBE_RETRY_BASE
        .saturating_mul(1u32 << shift)
        .min(RESUBSCRIBE_RETRY_MAX)
}

fn is_transient_resubscribe_error(err: &RpcError) -> bool {
    if err.code == "subscription_cancelled" || err.code == "session_not_live" {
        return false;
    }
    err.retryable != Some(false)
}

async fn run_auto_resubscribe(
    inner: Arc<Inner>,
    key: String,
    mut runtime: SessionRuntime,
    expected_identity: SessionIdentity,
    expected_owner: Option<ClientOwnershipRecord>,
    mut start_guard: SubscriptionStartGuard,
    replace_reason: SnapshotReplaceReason,
    mut result_tx: Option<
        tokio::sync::oneshot::Sender<Result<Option<SessionViewSnapshot>, RpcError>>,
    >,
) {
    let weak = Arc::downgrade(&inner);
    let mut attempt: u32 = 0;
    let mut current_inner = Some(inner);
    loop {
        let active_inner = current_inner
            .take()
            .expect("active inner present for resubscribe attempt");
        let expected_gen = match start_live_subscription_claimed(
            &active_inner,
            &key,
            &runtime,
            Some(replace_reason),
            &mut start_guard,
        )
        .await
        {
            Ok(snapshot) => {
                if let Some(tx) = result_tx.take() {
                    let _ = tx.send(Ok(Some(snapshot)));
                }
                break;
            }
            Err(err) => {
                let post_failure_gen = start_guard.release_now();
                if !is_transient_resubscribe_error(&err) {
                    if let Some(tx) = result_tx.take() {
                        let _ = tx.send(Err(err));
                    }
                    break;
                }
                let Some(expected_gen) = post_failure_gen else {
                    if let Some(tx) = result_tx.take() {
                        let _ = tx.send(Ok(None));
                    }
                    break;
                };
                attempt = attempt.saturating_add(1);
                if attempt > RESUBSCRIBE_MAX_ATTEMPTS {
                    if let Some(tx) = result_tx.take() {
                        let _ = tx.send(Err(err));
                    }
                    break;
                }
                expected_gen
            }
        };
        drop(active_inner);

        tokio::time::sleep(resubscribe_retry_backoff(attempt)).await;

        let Some(inner) = weak.upgrade() else {
            if let Some(tx) = result_tx.take() {
                let _ = tx.send(Ok(None));
            }
            break;
        };
        let next_claim = {
            let fleet = inner.fleet.lock().await;
            if fleet.session_identity(&key).as_ref() != Some(&expected_identity) {
                None
            } else if let Some(rt) = fleet
                .sessions
                .get(&key)
                .filter(|rt| rt.summary.lifecycle == SessionLifecycleState::Live)
            {
                if let Ok(mut subs) = inner.subscriptions.lock() {
                    subs.try_claim_start_if_unchanged(&key, expected_gen, expected_owner)
                        .map(|(gen, prev_entry)| {
                            let guard = SubscriptionStartGuard::new(
                                Arc::clone(&inner),
                                key.clone(),
                                gen,
                            );
                            (rt.clone(), guard, prev_entry)
                        })
                } else {
                    None
                }
            } else {
                None
            }
        };
        let Some((next_runtime, next_guard, prev_entry)) = next_claim else {
            if let Some(tx) = result_tx.take() {
                let _ = tx.send(Ok(None));
            }
            break;
        };
        if let Some(prev) = prev_entry {
            prev.task.abort();
        }
        runtime = next_runtime;
        start_guard = next_guard;
        current_inner = Some(inner);
    }
}

enum ReconcileAction {
    AbortOnly(Option<SubscriptionEntry>),
    Resubscribe {
        key: String,
        runtime: SessionRuntime,
        expected_identity: SessionIdentity,
        expected_owner: Option<ClientOwnershipRecord>,
        guard: SubscriptionStartGuard,
        prev_entry: Option<SubscriptionEntry>,
    },
}

/// Atomically validate `SessionIdentity` and claim or invalidate ALL subscriptions in
/// `invalidated` under the caller's already-held `fleet` lock (`fleet -> subscriptions` lock
/// order). Every claimed restart immediately receives its `SubscriptionStartGuard` so no
/// `Starting` slot can ever be stranded, and callers must dispatch the returned actions
/// synchronously via `dispatch_reconcile_actions` without yielding in between.
fn claim_reconcile_actions(
    inner: &Arc<Inner>,
    fleet: &FleetState,
    invalidated: Vec<(String, SessionIdentity)>,
) -> Vec<ReconcileAction> {
    if invalidated.is_empty() {
        return Vec::new();
    }
    let Ok(mut subs) = inner.subscriptions.lock() else {
        return Vec::new();
    };
    let mut actions = Vec::with_capacity(invalidated.len());
    for (key, expected_identity) in invalidated {
        if fleet.session_identity(&key).as_ref() != Some(&expected_identity) {
            continue;
        }
        let live_runtime = fleet
            .sessions
            .get(&key)
            .filter(|rt| rt.summary.lifecycle == SessionLifecycleState::Live)
            .cloned();
        if subs.has_subscription_intent(&key) {
            if let Some(runtime) = live_runtime {
                let expected_owner = subs.client_owners.get(&key).copied();
                let (gen, prev_entry) = subs.claim_start(&key);
                let guard = SubscriptionStartGuard::new(Arc::clone(inner), key.clone(), gen);
                actions.push(ReconcileAction::Resubscribe {
                    key,
                    runtime,
                    expected_identity,
                    expected_owner,
                    guard,
                    prev_entry,
                });
            } else {
                actions.push(ReconcileAction::AbortOnly(subs.invalidate_and_remove(&key)));
            }
        } else {
            actions.push(ReconcileAction::AbortOnly(subs.invalidate_and_remove(&key)));
        }
    }
    actions
}

/// Synchronously abort superseded subscriber tasks and spawn all claimed auto-resubscribe
/// tasks without awaiting between them.
fn dispatch_reconcile_actions(inner: &Arc<Inner>, actions: Vec<ReconcileAction>) {
    for action in actions {
        match action {
            ReconcileAction::AbortOnly(prev_entry) => {
                if let Some(entry) = prev_entry {
                    entry.task.abort();
                }
            }
            ReconcileAction::Resubscribe {
                key,
                runtime,
                expected_identity,
                expected_owner,
                guard,
                prev_entry,
            } => {
                if let Some(prev) = prev_entry {
                    prev.task.abort();
                }
                let inner = Arc::clone(inner);
                tokio::spawn(run_auto_resubscribe(
                    inner,
                    key,
                    runtime,
                    expected_identity,
                    expected_owner,
                    guard,
                    SnapshotReplaceReason::Resync,
                    None,
                ));
            }
        }
    }
}

#[cfg(test)]
async fn reconcile_invalidated_subscriptions(
    inner: &Arc<Inner>,
    invalidated: Vec<(String, SessionIdentity)>,
) {
    if invalidated.is_empty() {
        return;
    }
    let actions = {
        let fleet = inner.fleet.lock().await;
        claim_reconcile_actions(inner, &fleet, invalidated)
    };
    dispatch_reconcile_actions(inner, actions);
}

async fn current_runtime(
    inner: &Arc<Inner>,
    session_key: &str,
) -> Result<SessionRuntime, RpcError> {
    let existing = inner.fleet.lock().await.sessions.get(session_key).cloned();
    if let Some(runtime) = existing {
        return Ok(runtime);
    }
    let _ = refresh_fleet(inner, false).await;
    let refreshed = inner.fleet.lock().await.sessions.get(session_key).cloned();
    refreshed.ok_or_else(|| rpc_error("unknown_session", format!("unknown session: {session_key}")))
}

async fn current_runtime_with_identity(
    inner: &Arc<Inner>,
    session_key: &str,
) -> Result<(SessionRuntime, SessionIdentity), RpcError> {
    {
        let fleet = inner.fleet.lock().await;
        if let (Some(runtime), Some(identity)) = (
            fleet.sessions.get(session_key).cloned(),
            fleet.session_identity(session_key),
        ) {
            return Ok((runtime, identity));
        }
    }
    let _ = refresh_fleet(inner, false).await;
    let fleet = inner.fleet.lock().await;
    match (
        fleet.sessions.get(session_key).cloned(),
        fleet.session_identity(session_key),
    ) {
        (Some(runtime), Some(identity)) => Ok((runtime, identity)),
        _ => Err(rpc_error(
            "unknown_session",
            format!("unknown session: {session_key}"),
        )),
    }
}

async fn ssh_config(inner: &Arc<Inner>, alias: &str) -> Result<SshHostConfig, RpcError> {
    let config = inner
        .fleet
        .lock()
        .await
        .ssh_hosts
        .iter()
        .find(|host| host.alias == alias)
        .cloned();
    config.ok_or_else(|| rpc_error("unknown_host", format!("unknown ssh host: {alias}")))
}

async fn connect_session(
    inner: &Arc<Inner>,
    session_key: &str,
) -> Result<SessionConnection, RpcError> {
    let runtime = current_runtime(inner, session_key).await?;
    connect_runtime(inner, &runtime).await
}

async fn connect_runtime(
    inner: &Arc<Inner>,
    runtime: &SessionRuntime,
) -> Result<SessionConnection, RpcError> {
    let port = runtime
        .record
        .as_ref()
        .and_then(|record| record.port)
        .ok_or_else(|| rpc_error("session_not_live", "session is not running"))?;
    let token = runtime
        .token
        .clone()
        .ok_or_else(|| rpc_error("session_not_live", "session credential is unavailable"))?;
    if let Some(alias) = &runtime.ssh_alias {
        let config = {
            let fleet = inner.fleet.lock().await;
            fleet
                .ssh_hosts
                .iter()
                .find(|host| &host.alias == alias)
                .cloned()
        }
        .ok_or_else(|| rpc_error("unknown_host", format!("unknown ssh host: {alias}")))?;
        let provider = SshHostProvider::new(config, inner.ssh_runner.clone());
        let tunnel = provider
            .open_tunnel(port)
            .await
            .map_err(fleet_error_to_rpc)?;
        let base_url = tunnel.base_url();
        let client = Arc::new(DaemonClient::new(base_url, token));
        Ok(SessionConnection {
            client,
            tunnel: Some(tunnel),
        })
    } else {
        let client = Arc::new(DaemonClient::new(format!("http://127.0.0.1:{port}"), token));
        Ok(SessionConnection {
            client,
            tunnel: None,
        })
    }
}

fn merge_needs_attention(
    sse: SessionReloadStatus,
    mut http: SessionReloadStatus,
) -> SessionReloadStatus {
    for item in sse.failed {
        if !http.failed.contains(&item) {
            http.failed.push(item);
        }
    }
    for detail in sse.failed_details {
        if !http.failed_details.contains(&detail) {
            http.failed_details.push(detail);
        }
    }
    for field in sse.unknown_fields {
        if !http.unknown_fields.contains(&field) {
            http.unknown_fields.push(field);
        }
    }
    http.unknown_fields.sort();
    http.unknown_fields.dedup();
    http.deferred = http.deferred || sse.deferred;
    http.can_retry = http.can_retry || sse.can_retry;
    if !sse.detail.is_empty() && !http.detail.contains(&sse.detail) {
        if http.detail.is_empty() {
            http.detail = sse.detail;
        } else {
            http.detail = format!("{} {}", http.detail, sse.detail);
        }
    }
    http
}

fn job_status_is_terminal(status: &str) -> bool {
    matches!(
        status.to_ascii_lowercase().as_str(),
        "completed"
            | "succeeded"
            | "success"
            | "done"
            | "failed"
            | "error"
            | "errored"
            | "cancelled"
            | "canceled"
            | "killed"
            | "exited"
            | "stopped"
            | "terminated"
            | "timed_out"
            | "timeout"
    )
}

fn reload_status_queued_timeout() -> SessionReloadStatus {
    SessionReloadStatus {
        phase: SessionReloadPhase::NeedsAttention,
        label: "Config needs attention".to_string(),
        detail: "Queued config reload could not be confirmed before timing out. Retry manually or save config again."
            .to_string(),
        failed: Vec::new(),
        failed_details: Vec::new(),
        deferred: false,
        unknown_fields: Vec::new(),
        can_retry: true,
    }
}

fn reload_status_unreachable_exhausted() -> SessionReloadStatus {
    SessionReloadStatus {
        phase: SessionReloadPhase::NeedsAttention,
        label: "Config needs attention".to_string(),
        detail: "Automatic config reload could not verify daemon activity after retries. Retry manually."
            .to_string(),
        failed: Vec::new(),
        failed_details: Vec::new(),
        deferred: false,
        unknown_fields: Vec::new(),
        can_retry: true,
    }
}

fn reload_status_queued_unconfirmed_exhausted() -> SessionReloadStatus {
    SessionReloadStatus {
        phase: SessionReloadPhase::NeedsAttention,
        label: "Config needs attention".to_string(),
        detail: "Queued config reload completed without confirming config adoption after retries. Retry manually or save config again."
            .to_string(),
        failed: Vec::new(),
        failed_details: Vec::new(),
        deferred: false,
        unknown_fields: Vec::new(),
        can_retry: true,
    }
}

struct ManualReloadGuard {
    inner: Arc<Inner>,
    session_key: String,
    managed_token: Option<u64>,
    published_reloading: bool,
    armed: bool,
}

impl ManualReloadGuard {
    fn new(inner: Arc<Inner>, session_key: String, managed_token: Option<u64>) -> Self {
        Self {
            inner,
            session_key,
            managed_token,
            published_reloading: false,
            armed: true,
        }
    }

    fn mark_reloading_published(&mut self) {
        self.published_reloading = true;
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for ManualReloadGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if let Some(tok) = self.managed_token {
            if !self.inner.auto_reload.is_current_token(&self.session_key, tok) {
                return;
            }
            if self.inner.auto_reload.pending_origin(&self.session_key)
                == PendingReloadOrigin::ManualInFlight
            {
                self.inner.auto_reload.set_pending_origin(
                    &self.session_key,
                    tok,
                    PendingReloadOrigin::None,
                );
                if self.inner.auto_reload.has_any_active_dirty() {
                    self.inner.auto_reload.notify_wake();
                }
            }
        }
        if self.published_reloading {
            let still_reloading = self
                .inner
                .get_reload_status(&self.session_key)
                .is_some_and(|st| st.phase == SessionReloadPhase::Reloading);
            if still_reloading {
                self.inner
                    .update_session_reload_status(&self.session_key, None);
            }
        }
    }
}

async fn reload_session_daemon(
    inner: &Arc<Inner>,
    session_key: &str,
) -> Result<ReloadDaemonResponse, RpcError> {
    let reload_lock = inner.reload_lock_for(session_key);
    let _reload_guard = reload_lock.lock().await;
    let managed_token = inner
        .managed_local_instance(session_key)
        .map(|inst| inst.instance_token);
    let dirty_gen_at_start = managed_token
        .and_then(|tok| inner.auto_reload.dirty_generation_for(session_key, tok));
    if let Some(tok) = managed_token {
        inner
            .auto_reload
            .set_pending_origin(session_key, tok, PendingReloadOrigin::ManualInFlight);
    }
    let mut manual_guard = ManualReloadGuard::new(
        Arc::clone(inner),
        session_key.to_string(),
        managed_token,
    );

    let connection = match connect_session(inner, session_key).await {
        Ok(conn) => conn,
        Err(err) => {
            if let Some(tok) = managed_token {
                if !inner.auto_reload.is_current_token(session_key, tok) {
                    manual_guard.disarm();
                    return Err(err);
                }
                inner
                    .auto_reload
                    .set_pending_origin(session_key, tok, PendingReloadOrigin::None);
            }
            inner.update_session_reload_status(
                session_key,
                Some(reload_status_from_error(&ClientError::Transport(
                    err.message.clone(),
                ))),
            );
            manual_guard.disarm();
            return Err(err);
        }
    };
    let subscriber = inner
        .subscriptions
        .lock()
        .ok()
        .and_then(|subs| subs.active_subscriber(session_key));
    let event_seq_before = subscriber
        .as_ref()
        .map(SessionSubscriber::reload_event_seq)
        .unwrap_or(0);
    let completed_seq_before = subscriber
        .as_ref()
        .map(SessionSubscriber::reload_completed_seq)
        .unwrap_or(0);

    // Revalidate managed instance token after connect_session().await before publishing Reloading.
    if let Some(tok) = managed_token {
        if !inner.auto_reload.is_current_token(session_key, tok) {
            manual_guard.disarm();
            return Err(rpc_error(
                "session_replaced",
                "managed session instance was replaced before reload dispatch",
            ));
        }
    }

    inner.update_session_reload_status(session_key, Some(reload_status_reloading()));
    manual_guard.mark_reloading_published();

    let reload_result = connection.client.reload_daemon().await;

    // If this was a managed local instance that was retired or replaced while HTTP was in flight,
    // discard stale status publication and coordinator origin updates.
    if let Some(tok) = managed_token {
        if !inner.auto_reload.is_current_token(session_key, tok) {
            manual_guard.disarm();
            return match reload_result {
                Ok(fetched) => Ok(fetched.value),
                Err(err) => {
                    let http_status = reload_status_from_error(&err);
                    let mut rpc_error = client_error_to_rpc(err);
                    rpc_error.message = http_status.detail;
                    Err(rpc_error)
                }
            };
        }
    }

    match reload_result {
        Ok(fetched) => {
            for diagnostic in &fetched.diagnostics {
                inner.emit_event(BridgeEvent::SessionUnknownWire {
                    session_key: session_key.to_string(),
                    diagnostic: diagnostic.clone(),
                });
            }
            let sse_events_arrived = subscriber
                .as_ref()
                .map(|sub| sub.reload_event_seq() > event_seq_before)
                .unwrap_or(false);
            let sse_completed = subscriber
                .as_ref()
                .map(|sub| sub.reload_completed_seq() > completed_seq_before)
                .unwrap_or(false);
            let current_sub_status = subscriber.as_ref().and_then(SessionSubscriber::reload_status);
            let sse_needs_attention = sse_events_arrived
                && matches!(
                    current_sub_status.as_ref().map(|s| s.phase),
                    Some(SessionReloadPhase::NeedsAttention)
                );

            let http_status = reload_status_from_response(&fetched.value, &[]);
            let clean_immediate = !sse_needs_attention
                && !fetched.value.queued
                && fetched.value.failed.is_empty()
                && !fetched.value.plugins_deferred
                && fetched.value.unknown_fields.is_empty()
                && fetched.diagnostics.is_empty();
            let pure_queued_pending = fetched.value.queued
                && !sse_completed
                && !sse_needs_attention
                && fetched.value.failed.is_empty()
                && !fetched.value.plugins_deferred
                && fetched.value.unknown_fields.is_empty()
                && fetched.diagnostics.is_empty();

            match (sse_needs_attention, current_sub_status, http_status) {
                (true, Some(sse_st), Some(http_st))
                    if http_st.phase == SessionReloadPhase::NeedsAttention =>
                {
                    let merged = merge_needs_attention(sse_st, http_st);
                    inner.update_session_reload_status(session_key, Some(merged));
                }
                (true, sse_st, _) => {
                    inner.set_persisted_reload_status(session_key, sse_st);
                }
                (false, sse_st, _)
                    if fetched.value.queued && fetched.diagnostics.is_empty() && sse_completed =>
                {
                    inner.set_persisted_reload_status(session_key, sse_st);
                }
                (false, _, http_st) => {
                    inner.update_session_reload_status(session_key, http_st);
                }
            }
            if let Some(tok) = managed_token {
                if clean_immediate {
                    if let Some(gen) = dirty_gen_at_start {
                        inner
                            .auto_reload
                            .confirm_generation_if_unchanged(session_key, tok, gen);
                    } else {
                        inner.auto_reload.set_pending_origin(
                            session_key,
                            tok,
                            PendingReloadOrigin::None,
                        );
                    }
                } else if pure_queued_pending {
                    inner.auto_reload.set_pending_origin(
                        session_key,
                        tok,
                        PendingReloadOrigin::DaemonQueued {
                            generation: dirty_gen_at_start,
                            deadline: tokio::time::Instant::now() + inner.queued_reload_timeout,
                        },
                    );
                } else {
                    inner.auto_reload.set_pending_origin(
                        session_key,
                        tok,
                        PendingReloadOrigin::None,
                    );
                }
            }
            manual_guard.disarm();
            Ok(fetched.value)
        }
        Err(err) => {
            let sse_events_arrived = subscriber
                .as_ref()
                .map(|sub| sub.reload_event_seq() > event_seq_before)
                .unwrap_or(false);
            let sse_completed = subscriber
                .as_ref()
                .map(|sub| sub.reload_completed_seq() > completed_seq_before)
                .unwrap_or(false);
            let current_sub_status = subscriber.as_ref().and_then(SessionSubscriber::reload_status);
            let sse_needs_attention = sse_events_arrived
                && matches!(
                    current_sub_status.as_ref().map(|s| s.phase),
                    Some(SessionReloadPhase::NeedsAttention)
                );

            let is_already_queued = matches!(
                &err,
                ClientError::OperationConflict { code, .. } if code == "reload_already_queued"
            );
            let http_status = reload_status_from_error(&err);
            let mut rpc_error = client_error_to_rpc(err);
            rpc_error.message = http_status.detail.clone();
            if http_status.phase == SessionReloadPhase::WaitingForIdle
                && (sse_completed || sse_needs_attention)
            {
                inner.set_persisted_reload_status(session_key, current_sub_status);
                if let Some(tok) = managed_token {
                    inner.auto_reload.set_pending_origin(
                        session_key,
                        tok,
                        PendingReloadOrigin::None,
                    );
                }
            } else if sse_needs_attention
                && http_status.phase == SessionReloadPhase::NeedsAttention
            {
                let merged = match current_sub_status {
                    Some(sse_st) => merge_needs_attention(sse_st, http_status),
                    None => http_status,
                };
                inner.update_session_reload_status(session_key, Some(merged));
                if let Some(tok) = managed_token {
                    inner.auto_reload.set_pending_origin(
                        session_key,
                        tok,
                        PendingReloadOrigin::None,
                    );
                }
            } else {
                inner.update_session_reload_status(session_key, Some(http_status));
                if let Some(tok) = managed_token {
                    if is_already_queued {
                        inner.auto_reload.set_pending_origin(
                            session_key,
                            tok,
                            PendingReloadOrigin::DaemonQueued {
                                generation: dirty_gen_at_start,
                                deadline: tokio::time::Instant::now() + inner.queued_reload_timeout,
                            },
                        );
                    } else {
                        inner.auto_reload.set_pending_origin(
                            session_key,
                            tok,
                            PendingReloadOrigin::None,
                        );
                    }
                }
            }
            manual_guard.disarm();
            Err(rpc_error)
        }
    }
}

enum AutoReloadProbe {
    Admitted(Arc<DaemonClient>),
    Retired,
    Busy { reasons: Vec<String> },
    PendingReload,
    Unreachable,
}

/// Strictly read-only admission probe (never mutates reload status or coordinator state;
/// only binds/verifies `daemon_epoch` on the managed instance).
async fn probe_auto_reload_admission(
    inner: &Arc<Inner>,
    session_key: &str,
    expected_token: u64,
) -> AutoReloadProbe {
    let Some(expected) = inner.managed_local_instance(session_key) else {
        return AutoReloadProbe::Retired;
    };
    if expected.instance_token != expected_token {
        return AutoReloadProbe::Retired;
    }

    let runtime = {
        let fleet = inner.fleet.lock().await;
        fleet.sessions.get(session_key).cloned()
    };
    let Some(runtime) = runtime else {
        return AutoReloadProbe::Retired;
    };
    if runtime.ssh_alias.is_some()
        || runtime.summary.lifecycle != SessionLifecycleState::Live
        || runtime.summary.session_id != expected.session_id
        || runtime.record.as_ref().and_then(|r| r.pid) != expected.pid
        || runtime.record.as_ref().and_then(|r| r.port) != expected.port
    {
        return AutoReloadProbe::Retired;
    }

    // Block automation if another reload is already in flight or daemon-queued (before timeout).
    match inner.auto_reload.pending_origin(session_key) {
        PendingReloadOrigin::ManualInFlight => return AutoReloadProbe::PendingReload,
        PendingReloadOrigin::DaemonQueued { deadline, .. }
            if tokio::time::Instant::now() < deadline =>
        {
            return AutoReloadProbe::PendingReload;
        }
        PendingReloadOrigin::None
        | PendingReloadOrigin::SchedulerHold
        | PendingReloadOrigin::DaemonQueued { .. } => {}
    }

    if let Some(status) = inner.get_reload_status(session_key) {
        match status.phase {
            SessionReloadPhase::Reloading => return AutoReloadProbe::PendingReload,
            SessionReloadPhase::WaitingForIdle
                if !matches!(
                    inner.auto_reload.pending_origin(session_key),
                    PendingReloadOrigin::SchedulerHold | PendingReloadOrigin::DaemonQueued { .. }
                ) =>
            {
                return AutoReloadProbe::PendingReload;
            }
            _ => {}
        }
    }

    let Ok(connection) = connect_runtime(inner, &runtime).await else {
        return AutoReloadProbe::Unreachable;
    };
    let client = connection.client;

    let fetched = tokio::time::timeout(Duration::from_secs(2), async {
        tokio::join!(client.get_sync(), client.get_state(), client.get_jobs())
    })
    .await;
    let Ok((Ok(sync), Ok(state), Ok(jobs))) = fetched else {
        return AutoReloadProbe::Unreachable;
    };

    if !inner.bind_or_verify_managed_epoch(session_key, expected_token, &sync.value.daemon_epoch) {
        return AutoReloadProbe::Retired;
    }

    // Affirmative evidence of inactivity required: unknown wire diagnostics on sync/state
    // or unrecognized job statuses block automation.
    let mut reasons = Vec::new();
    if !sync.diagnostics.is_empty() || !state.diagnostics.is_empty() {
        reasons.push("unrecognized daemon activity fields".to_string());
    }

    let turn_in_flight = state.value.turn_in_flight
        || sync
            .value
            .turn
            .as_ref()
            .is_some_and(|t| t.phase != "idle");
    let mut active_job_count = 0usize;
    let mut active_service_count = 0usize;
    let mut unknown_job_status = false;
    for job in &jobs {
        if job_is_active(&job.status) {
            if job.job_kind == "service" {
                active_service_count += 1;
            } else {
                active_job_count += 1;
            }
        } else if !job_status_is_terminal(&job.status) {
            unknown_job_status = true;
        }
    }
    let mut sync_job_count = 0usize;
    let mut sync_service_count = 0usize;
    for job in &sync.value.jobs {
        if job_is_active(&job.status) {
            if job.kind == "service" {
                sync_service_count += 1;
            } else {
                sync_job_count += 1;
            }
        } else if !job_status_is_terminal(&job.status) {
            unknown_job_status = true;
        }
    }
    active_job_count = active_job_count.max(sync_job_count);
    active_service_count = active_service_count.max(sync_service_count);
    let waiting_interrogative =
        !sync.value.interrogatives.is_empty() || !state.value.pending_interrogatives.is_empty();

    if turn_in_flight {
        reasons.push("active turn".to_string());
    }
    if active_job_count > 0 {
        reasons.push(format!(
            "{active_job_count} running job{}",
            plural(active_job_count)
        ));
    }
    if active_service_count > 0 {
        reasons.push(format!(
            "{active_service_count} active service{}",
            plural(active_service_count)
        ));
    }
    if waiting_interrogative {
        reasons.push("pending question or approval".to_string());
    }
    if unknown_job_status {
        reasons.push("unrecognized job status".to_string());
    }

    if !reasons.is_empty() {
        return AutoReloadProbe::Busy { reasons };
    }

    AutoReloadProbe::Admitted(client)
}

fn preserves_existing_needs_attention(inner: &Inner, session_key: &str) -> bool {
    matches!(
        inner.get_reload_status(session_key).map(|s| s.phase),
        Some(SessionReloadPhase::NeedsAttention)
    )
}

async fn attempt_auto_reload_for_session(
    inner: &Arc<Inner>,
    session_key: &str,
    expected_token: u64,
) {
    // Strictly read-only preflight before taking the per-session reload lock.
    let Some(inst) = inner.managed_local_instance(session_key) else {
        return;
    };
    if inst.instance_token != expected_token {
        return;
    }
    match inner.auto_reload.pending_origin(session_key) {
        PendingReloadOrigin::ManualInFlight => return,
        PendingReloadOrigin::DaemonQueued { deadline, .. }
            if tokio::time::Instant::now() < deadline =>
        {
            return;
        }
        PendingReloadOrigin::None
        | PendingReloadOrigin::SchedulerHold
        | PendingReloadOrigin::DaemonQueued { .. } => {}
    }

    let reload_lock = inner.reload_lock_for(session_key);
    let _reload_guard = reload_lock.lock().await;

    // Re-verify instance identity inside the lock.
    let Some(inst) = inner.managed_local_instance(session_key) else {
        return;
    };
    if inst.instance_token != expected_token {
        return;
    }

    // Reconcile timed-out daemon-queued reloads (even when no subscriber is mounted).
    if let PendingReloadOrigin::DaemonQueued {
        generation: queued_gen,
        deadline,
    } = inner.auto_reload.pending_origin(session_key)
    {
        if tokio::time::Instant::now() < deadline {
            return;
        }
        inner.auto_reload.set_pending_origin(
            session_key,
            expected_token,
            PendingReloadOrigin::None,
        );
        if let Some(qgen) = queued_gen {
            inner
                .auto_reload
                .mark_failed_generation(session_key, expected_token, qgen);
        }
        if !preserves_existing_needs_attention(inner, session_key) {
            inner.update_session_reload_status(session_key, Some(reload_status_queued_timeout()));
        }
        // If a newer generation (> qgen) is already waiting, fall through and attempt it now!
        let next_gen = inner
            .auto_reload
            .dirty_generation_for(session_key, expected_token);
        if next_gen.is_none() || next_gen == queued_gen {
            return;
        }
    }

    let Some(gen) = inner
        .auto_reload
        .dirty_generation_for(session_key, expected_token)
    else {
        return;
    };

    // Perform full read-only admission probe inside the lock, then apply state transitions under the lock.
    let client = match probe_auto_reload_admission(inner, session_key, expected_token).await {
        AutoReloadProbe::Admitted(client) => client,
        AutoReloadProbe::Retired => {
            inner.retire_managed_local_daemon_if_token(session_key, expected_token);
            return;
        }
        AutoReloadProbe::PendingReload => return,
        AutoReloadProbe::Unreachable => {
            if inner
                .auto_reload
                .schedule_transient_retry(session_key, expected_token, gen)
                == RetryOutcome::Exhausted
                && !preserves_existing_needs_attention(inner, session_key)
            {
                inner.update_session_reload_status(
                    session_key,
                    Some(reload_status_unreachable_exhausted()),
                );
            }
            return;
        }
        AutoReloadProbe::Busy { reasons } => {
            if !inner.auto_reload.set_pending_origin(
                session_key,
                expected_token,
                PendingReloadOrigin::SchedulerHold,
            ) {
                return;
            }
            // Preserve any unresolved NeedsAttention diagnostics rather than overwriting with WaitingForIdle.
            if !preserves_existing_needs_attention(inner, session_key) {
                inner.update_session_reload_status(
                    session_key,
                    Some(reload_status_waiting_for_idle(format!(
                        "Config changed; waiting for idle ({}).",
                        reasons.join(", ")
                    ))),
                );
            }
            return;
        }
    };

    let subscriber = inner
        .subscriptions
        .lock()
        .ok()
        .and_then(|subs| subs.active_subscriber(session_key));
    let event_seq_before = subscriber
        .as_ref()
        .map(SessionSubscriber::reload_event_seq)
        .unwrap_or(0);
    let completed_seq_before = subscriber
        .as_ref()
        .map(SessionSubscriber::reload_completed_seq)
        .unwrap_or(0);

    if !inner.auto_reload.set_pending_origin(
        session_key,
        expected_token,
        PendingReloadOrigin::None,
    ) {
        return;
    }
    inner.update_session_reload_status(session_key, Some(reload_status_reloading()));

    let reload_result = client.reload_daemon().await;

    // Validate instance_token before publishing HTTP results or updating coordinator state.
    if !inner.auto_reload.is_current_token(session_key, expected_token) {
        return;
    }

    match reload_result {
        Ok(fetched) => {
            for diagnostic in &fetched.diagnostics {
                inner.emit_event(BridgeEvent::SessionUnknownWire {
                    session_key: session_key.to_string(),
                    diagnostic: diagnostic.clone(),
                });
            }
            let sse_events_arrived = subscriber
                .as_ref()
                .map(|sub| sub.reload_event_seq() > event_seq_before)
                .unwrap_or(false);
            let sse_completed = subscriber
                .as_ref()
                .map(|sub| sub.reload_completed_seq() > completed_seq_before)
                .unwrap_or(false);
            let current_sub_status = subscriber.as_ref().and_then(SessionSubscriber::reload_status);
            let sse_needs_attention = sse_events_arrived
                && matches!(
                    current_sub_status.as_ref().map(|s| s.phase),
                    Some(SessionReloadPhase::NeedsAttention)
                );

            let http_status = reload_status_from_response(&fetched.value, &[]);
            let is_clean_immediate = !sse_needs_attention
                && !fetched.value.queued
                && fetched.value.failed.is_empty()
                && !fetched.value.plugins_deferred
                && fetched.value.unknown_fields.is_empty()
                && fetched.diagnostics.is_empty();

            if is_clean_immediate {
                inner
                    .auto_reload
                    .confirm_generation_if_unchanged(session_key, expected_token, gen);
                inner.update_session_reload_status(session_key, None);
                if let Some(control) = inner
                    .subscriptions
                    .lock()
                    .ok()
                    .and_then(|subs| subs.active_control(session_key))
                {
                    control.request_refresh_state();
                    control.request_refresh_catalog();
                }
            } else {
                match (sse_needs_attention, current_sub_status, http_status) {
                    (true, Some(sse_st), Some(http_st))
                        if http_st.phase == SessionReloadPhase::NeedsAttention =>
                    {
                        let merged = merge_needs_attention(sse_st, http_st);
                        inner.update_session_reload_status(session_key, Some(merged));
                    }
                    (true, sse_st, _) => {
                        inner.set_persisted_reload_status(session_key, sse_st);
                    }
                    (false, sse_st, _)
                        if fetched.value.queued
                            && fetched.diagnostics.is_empty()
                            && sse_completed =>
                    {
                        inner.set_persisted_reload_status(session_key, sse_st);
                    }
                    (false, _, http_st) => {
                        inner.update_session_reload_status(session_key, http_st);
                    }
                }

                let is_pure_queued = fetched.value.queued
                    && fetched.value.failed.is_empty()
                    && !fetched.value.plugins_deferred
                    && fetched.value.unknown_fields.is_empty()
                    && fetched.diagnostics.is_empty()
                    && !sse_needs_attention;
                if is_pure_queued {
                    if sse_completed {
                        if inner.auto_reload.schedule_transient_retry(
                            session_key,
                            expected_token,
                            gen,
                        ) == RetryOutcome::Exhausted
                            && !preserves_existing_needs_attention(inner, session_key)
                        {
                            inner.update_session_reload_status(
                                session_key,
                                Some(reload_status_queued_unconfirmed_exhausted()),
                            );
                        }
                    } else {
                        inner.auto_reload.set_pending_origin(
                            session_key,
                            expected_token,
                            PendingReloadOrigin::DaemonQueued {
                                generation: Some(gen),
                                deadline: tokio::time::Instant::now() + inner.queued_reload_timeout,
                            },
                        );
                    }
                } else {
                    inner
                        .auto_reload
                        .mark_failed_generation(session_key, expected_token, gen);
                }
            }
        }
        Err(err) => {
            let sse_events_arrived = subscriber
                .as_ref()
                .map(|sub| sub.reload_event_seq() > event_seq_before)
                .unwrap_or(false);
            let sse_completed = subscriber
                .as_ref()
                .map(|sub| sub.reload_completed_seq() > completed_seq_before)
                .unwrap_or(false);
            let current_sub_status = subscriber.as_ref().and_then(SessionSubscriber::reload_status);
            let sse_needs_attention = sse_events_arrived
                && matches!(
                    current_sub_status.as_ref().map(|s| s.phase),
                    Some(SessionReloadPhase::NeedsAttention)
                );

            let is_already_queued = matches!(
                &err,
                ClientError::OperationConflict { code, .. } if code == "reload_already_queued"
            );
            let is_transient = matches!(
                err,
                ClientError::Transport(_)
                    | ClientError::ResyncRequired { .. }
                    | ClientError::OperationConflict { .. }
            ) || matches!(err, ClientError::Http { status, .. } if status >= 500);

            let http_status = reload_status_from_error(&err);
            if http_status.phase == SessionReloadPhase::WaitingForIdle
                && (sse_completed || sse_needs_attention)
            {
                inner.set_persisted_reload_status(session_key, current_sub_status);
            } else if sse_needs_attention
                && http_status.phase == SessionReloadPhase::NeedsAttention
            {
                let merged = match current_sub_status {
                    Some(sse_st) => merge_needs_attention(sse_st, http_status),
                    None => http_status,
                };
                inner.update_session_reload_status(session_key, Some(merged));
            } else {
                inner.update_session_reload_status(session_key, Some(http_status));
            }

            if is_already_queued {
                inner.auto_reload.set_pending_origin(
                    session_key,
                    expected_token,
                    PendingReloadOrigin::DaemonQueued {
                        generation: Some(gen),
                        deadline: tokio::time::Instant::now() + inner.queued_reload_timeout,
                    },
                );
            } else if is_transient {
                inner
                    .auto_reload
                    .schedule_transient_retry(session_key, expected_token, gen);
            } else {
                inner
                    .auto_reload
                    .mark_failed_generation(session_key, expected_token, gen);
            }
        }
    }
}

async fn run_auto_reload_scheduler(weak: Weak<Inner>) {
    let Some(wake) = weak.upgrade().map(|inner| inner.auto_reload.wake_handle()) else {
        return;
    };
    loop {
        let Some(inner) = weak.upgrade() else {
            break;
        };
        let now = tokio::time::Instant::now();
        let (due, _, _, _) = inner.auto_reload.collect_due(now);
        for (session_key, instance_token) in due {
            attempt_auto_reload_for_session(&inner, &session_key, instance_token).await;
        }
        let (_, any_pending_work, earliest_deadline, has_scheduler_hold) =
            inner.auto_reload.collect_due(tokio::time::Instant::now());
        drop(inner);
        if !any_pending_work {
            wake.notified().await;
        } else {
            let sleep_until = match (earliest_deadline, has_scheduler_hold) {
                (Some(deadline), true) => {
                    deadline.min(tokio::time::Instant::now() + Duration::from_millis(250))
                }
                (Some(deadline), false) => deadline,
                (None, _) => tokio::time::Instant::now() + Duration::from_millis(250),
            };
            tokio::select! {
                _ = tokio::time::sleep_until(sleep_until) => {}
                _ = wake.notified() => {}
            }
        }
    }
}

pub(crate) struct PluginProxyParts {
    pub method: Method,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub content_type: Option<String>,
}

pub(crate) async fn proxy_plugin_http(
    inner: &Arc<Inner>,
    session_key: &str,
    plugin: &str,
    parts: PluginProxyParts,
) -> Result<PluginHttpResponse, RpcError> {
    let connection = connect_session(inner, session_key).await?;
    connection
        .client
        .plugin_http(
            parts.method,
            plugin,
            &parts.path,
            &parts.query,
            parts.body,
            parts.content_type.as_deref(),
        )
        .await
        .map_err(client_error_to_rpc)
}

#[cfg(test)]
async fn update_runtime_summary(
    inner: &Arc<Inner>,
    session_key: &str,
    summary: SessionSummary,
) -> bool {
    update_runtime_summary_for_gen(inner, session_key, None, summary).await
}

async fn update_runtime_summary_for_gen(
    inner: &Arc<Inner>,
    session_key: &str,
    expected_gen: Option<u64>,
    mut summary: SessionSummary,
) -> bool {
    let mut fleet = inner.fleet.lock().await;
    if let Some(gen) = expected_gen {
        // Strictly preserve `fleet -> subscriptions` lock order and never hold across awaits.
        let active = inner
            .subscriptions
            .lock()
            .map(|subs| subs.is_active_current(session_key, gen))
            .unwrap_or(false);
        if !active {
            return false;
        }
    }
    let Some(runtime) = fleet.sessions.get_mut(session_key) else {
        return false;
    };
    summary.last_user_prompt_at_ms = summary
        .last_user_prompt_at_ms
        .max(runtime.summary.last_user_prompt_at_ms);
    summary.last_active_at_ms =
        max_optional_u64(runtime.summary.last_active_at_ms, summary.last_active_at_ms);
    // Trust the authoritative `SessionActivityMachine` projection in `summary.activity`
    // (no ORing stale completion flags or recalculating unread errors independently).
    if summary.activity.turn_in_flight
        || summary.activity.discreet_error.is_none()
        || summary.activity.unread_error
    {
        runtime.acknowledged_error = None;
    } else {
        runtime.acknowledged_error = summary.activity.discreet_error.clone();
    }
    if is_activity_busy(&summary.activity) {
        inner.record_session_busy(session_key);
    }
    if runtime.ssh_alias.is_none() && summary.lifecycle == SessionLifecycleState::Live {
        let current_sig = daemon_signature(runtime);
        let current_token = inner
            .managed_local_instance(session_key)
            .filter(|inst| managed_instance_matches_runtime(inst, runtime))
            .map(|inst| inst.instance_token);
        if let Some(reap_diag) = inner
            .matching_reap_diagnostic_entry(session_key, &current_sig, current_token)
            .and_then(|entry| entry.formatted_message())
        {
            let base = strip_reap_message(
                summary.activity.discreet_error.as_deref(),
                Some(reap_diag.as_str()),
            )
            .map(str::to_string);
            summary.activity.discreet_error =
                compose_discreet_error(base.as_deref(), Some(reap_diag.as_str()));
        }
    }
    if runtime.summary == summary {
        return false;
    }
    runtime.summary = summary;
    true
}

const EVIDENCE_SYNC_RETRY_BASE: Duration = Duration::from_millis(500);
const EVIDENCE_SYNC_RETRY_MAX: Duration = Duration::from_secs(30);
const EVIDENCE_SYNC_DIAG_THRESHOLD: u32 = 3;

fn evidence_sync_backoff(failures: u32) -> Duration {
    let shift = failures.saturating_sub(1).min(6);
    EVIDENCE_SYNC_RETRY_BASE
        .saturating_mul(1u32 << shift)
        .min(EVIDENCE_SYNC_RETRY_MAX)
}

async fn sync_session_evidence(
    inner: &Inner,
    session_key: &str,
    subscriber: &SessionSubscriber,
    merge_baseline: bool,
    is_rewind: bool,
) -> Result<u64, anyhow::Error> {
    let (captured_rev, next) = if merge_baseline {
        let persisted = inner.store.session_evidence(session_key);
        subscriber.merge_evidence_with_revision(|current, surviving_turns| {
            merge_reopened_evidence(persisted, current, surviving_turns, is_rewind)
        })
    } else {
        subscriber.snapshot_evidence_with_revision()
    };
    inner
        .store
        .set_session_evidence(session_key.to_string(), next)
        .await?;
    Ok(captured_rev)
}

async fn start_live_subscription_claimed(
    inner: &Arc<Inner>,
    session_key: &str,
    runtime: &SessionRuntime,
    replace_reason: Option<SnapshotReplaceReason>,
    start_guard: &mut SubscriptionStartGuard,
) -> Result<SessionViewSnapshot, RpcError> {
    let gen = start_guard.gen;

    #[cfg(test)]
    {
        let hook = inner
            .test_subscribe_before_connect
            .lock()
            .ok()
            .and_then(|slot| slot.clone());
        if let Some(hook) = hook {
            hook(session_key, gen)?;
        }
    }

    let connection = connect_runtime(inner, runtime).await?;

    let still_current = inner
        .subscriptions
        .lock()
        .map(|subs| subs.is_starting_current(session_key, gen))
        .unwrap_or(false);
    if !still_current {
        return Err(rpc_error(
            "subscription_cancelled",
            format!("subscription startup cancelled for {session_key}"),
        ));
    }

    // A background resync or rewind does not change the active harness.
    if replace_reason.is_none() {
        report_client_context(&connection.client).await;
    }
    let metadata = SessionMetadata {
        session_key: runtime.summary.session_key.clone(),
        host_id: runtime.summary.host_id.clone(),
        remote_host_label: runtime.summary.remote_host_label.clone(),
        session_id: runtime.summary.session_id.clone(),
        project_path: runtime.summary.project_path.clone(),
        project_name: runtime.summary.project_name.clone(),
        started_at: runtime.summary.started_at.clone(),
        last_active_at_ms: runtime.summary.last_active_at_ms,
        last_user_prompt_at_ms: runtime.summary.last_user_prompt_at_ms,
        harness_type: runtime.summary.harness_type.clone(),
        lifecycle: runtime.summary.lifecycle,
    };
    let client = connection.client.clone();
    let tunnel = connection.tunnel;
    let initial_activity = {
        let fleet = inner.fleet.lock().await;
        fleet
            .bg_trackers
            .get(session_key)
            .filter(|tracker| tracker.initialized)
            .map(|tracker| tracker.activity.clone())
    };
    let initial_was_unread = initial_activity
        .as_ref()
        .is_some_and(|activity| activity.unread_completion());
    let initial_evidence = inner.store.session_evidence(session_key);
    let config = SessionSubscriberConfig {
        initial_evidence,
        initial_reload_status: inner.get_reload_status(session_key),
        initial_activity,
        ..SessionSubscriberConfig::default()
    };
    let mut subscription = start_subscription(client, metadata, config)
        .await
        .map_err(client_error_to_rpc)?;

    #[cfg(test)]
    {
        let hook = inner
            .test_subscribe_after_baseline
            .lock()
            .ok()
            .and_then(|slot| slot.clone());
        if let Some(hook) = hook {
            hook(session_key, gen).await;
        }
    }

    let still_current = inner
        .subscriptions
        .lock()
        .map(|subs| subs.is_starting_current(session_key, gen))
        .unwrap_or(false);
    if !still_current {
        subscription.shutdown().await;
        return Err(rpc_error(
            "subscription_cancelled",
            format!("subscription startup cancelled for {session_key}"),
        ));
    }

    let subscriber = subscription.subscriber().clone();
    let control = subscription.control_handle();
    let baseline_saved_rev = match sync_session_evidence(
        inner,
        session_key,
        &subscriber,
        true,
        replace_reason == Some(SnapshotReplaceReason::Rewind),
    )
    .await
    {
        Ok(rev) => {
            inner.clear_evidence_sync_error(session_key);
            Some(rev)
        }
        Err(_) => None,
    };
    // Preserve unread_completion when no unread tracker was transferred (including a
    // concurrent SetSessionUnread(true) while startup was in flight), and honor any
    // concurrent error acknowledgement.
    {
        let fleet = inner.fleet.lock().await;
        if let Some(rt) = fleet.sessions.get(session_key) {
            let baseline = subscription.summary();
            if !baseline.activity.turn_in_flight {
                if !initial_was_unread
                    && rt.summary.activity.unread_completion
                    && !baseline.activity.unread_completion
                {
                    subscription.subscriber().set_unread(true);
                }
                if baseline.activity.unread_error
                    && baseline.activity.discreet_error.is_some()
                    && rt.acknowledged_error == baseline.activity.discreet_error
                {
                    subscription.subscriber().clear_notifications();
                }
            }
        }
    }

    let snapshot = subscription.snapshot();
    let summary = subscription.summary();
    let mut baseline_events = subscription.drain_events();
    if let Some(reason) = replace_reason {
        for event in &mut baseline_events {
            if let BridgeEvent::SessionSnapshotReplaced {
                reason: event_reason,
                ..
            } = event
            {
                *event_reason = reason;
            }
        }
    }

    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<()>();
    let mut subscription_opt = Some(subscription);
    let mut tunnel_opt = Some(tunnel);
    let committed = {
        let mut subscriptions = inner
            .subscriptions
            .lock()
            .map_err(|_| rpc_error("internal_error", "subscriptions lock poisoned"))?;
        if !subscriptions.is_starting_current(session_key, gen) {
            false
        } else {
            let mut subscription = subscription_opt
                .take()
                .expect("subscription present for commit");
            let tunnel = tunnel_opt.take().expect("tunnel present for commit");
            let weak = Arc::downgrade(inner);
            let key = session_key.to_string();
            let task = tokio::spawn(async move {
                let _tunnel = tunnel;
                if ready_rx.await.is_err() {
                    subscription.shutdown().await;
                    return;
                }
                let mut last_saved_rev = baseline_saved_rev;
                let mut evidence_failures: u32 = if last_saved_rev.is_some() { 0 } else { 1 };
                let mut next_evidence_retry_at: Option<tokio::time::Instant> =
                    if last_saved_rev.is_some() {
                        None
                    } else {
                        Some(tokio::time::Instant::now() + evidence_sync_backoff(1))
                    };
                let mut last_logged_error: Option<String> = None;

                loop {
                    let next_event = if let Some(deadline) = next_evidence_retry_at {
                        tokio::select! {
                            ev = subscription.next_event() => Some(ev),
                            _ = tokio::time::sleep_until(deadline) => None,
                        }
                    } else {
                        Some(subscription.next_event().await)
                    };

                    let Some(inner) = weak.upgrade() else {
                        break;
                    };

                    let Some(maybe_event) = next_event else {
                        // Retry timer fired: verify generation and retry dirty evidence sync.
                        let active = inner
                            .subscriptions
                            .lock()
                            .map(|subs| subs.is_active_current(&key, gen))
                            .unwrap_or(false);
                        if !active {
                            break;
                        }
                        let current_rev = subscription.evidence_revision();
                        if last_saved_rev == Some(current_rev) {
                            next_evidence_retry_at = None;
                            continue;
                        }
                        match sync_session_evidence(
                            &inner,
                            &key,
                            subscription.subscriber(),
                            false,
                            false,
                        )
                        .await
                        {
                            Ok(written_rev) => {
                                last_saved_rev = Some(written_rev);
                                evidence_failures = 0;
                                next_evidence_retry_at = None;
                                last_logged_error = None;
                                inner.clear_evidence_sync_error(&key);
                            }
                            Err(err) => {
                                evidence_failures = evidence_failures.saturating_add(1);
                                next_evidence_retry_at = Some(
                                    tokio::time::Instant::now()
                                        + evidence_sync_backoff(evidence_failures),
                                );
                                if evidence_failures >= EVIDENCE_SYNC_DIAG_THRESHOLD {
                                    let msg = format!(
                                        "failed to persist session evidence after {evidence_failures} attempts: {err}"
                                    );
                                    inner.record_evidence_sync_error(&key, msg.clone());
                                    if last_logged_error.as_deref() != Some(msg.as_str()) {
                                        eprintln!("pt-core: evidence sync error for {key}: {msg}");
                                        last_logged_error = Some(msg);
                                    }
                                }
                            }
                        }
                        continue;
                    };

                    let Some(event) = maybe_event else {
                        break;
                    };
                    let active = inner
                        .subscriptions
                        .lock()
                        .map(|subs| subs.is_active_current(&key, gen))
                        .unwrap_or(false);
                    if !active {
                        break;
                    }
                    let summary = subscription.summary();
                    let changed =
                        update_runtime_summary_for_gen(&inner, &key, Some(gen), summary).await;
                    if let BridgeEvent::SessionSnapshotReplaced { reason, .. } = &event {
                        match sync_session_evidence(
                            &inner,
                            &key,
                            subscription.subscriber(),
                            true,
                            *reason == SnapshotReplaceReason::Rewind,
                        )
                        .await
                        {
                            Ok(written_rev) => {
                                last_saved_rev = Some(written_rev);
                                evidence_failures = 0;
                                next_evidence_retry_at = None;
                                last_logged_error = None;
                                inner.clear_evidence_sync_error(&key);
                            }
                            Err(err) => {
                                evidence_failures = evidence_failures.saturating_add(1);
                                next_evidence_retry_at = Some(
                                    tokio::time::Instant::now()
                                        + evidence_sync_backoff(evidence_failures),
                                );
                                if evidence_failures >= EVIDENCE_SYNC_DIAG_THRESHOLD {
                                    let msg = format!(
                                        "failed to persist session evidence after {evidence_failures} attempts: {err}"
                                    );
                                    inner.record_evidence_sync_error(&key, msg.clone());
                                    if last_logged_error.as_deref() != Some(msg.as_str()) {
                                        eprintln!("pt-core: evidence sync error for {key}: {msg}");
                                        last_logged_error = Some(msg);
                                    }
                                }
                            }
                        }
                    } else {
                        let current_rev = subscription.evidence_revision();
                        let retry_due = next_evidence_retry_at
                            .is_none_or(|deadline| tokio::time::Instant::now() >= deadline);
                        if last_saved_rev != Some(current_rev) && retry_due {
                            match sync_session_evidence(
                                &inner,
                                &key,
                                subscription.subscriber(),
                                false,
                                false,
                            )
                            .await
                            {
                                Ok(written_rev) => {
                                    last_saved_rev = Some(written_rev);
                                    evidence_failures = 0;
                                    next_evidence_retry_at = None;
                                    last_logged_error = None;
                                    inner.clear_evidence_sync_error(&key);
                                }
                                Err(err) => {
                                    evidence_failures = evidence_failures.saturating_add(1);
                                    next_evidence_retry_at = Some(
                                        tokio::time::Instant::now()
                                            + evidence_sync_backoff(evidence_failures),
                                    );
                                    if evidence_failures >= EVIDENCE_SYNC_DIAG_THRESHOLD {
                                        let msg = format!(
                                            "failed to persist session evidence after {evidence_failures} attempts: {err}"
                                        );
                                        inner.record_evidence_sync_error(&key, msg.clone());
                                        if last_logged_error.as_deref() != Some(msg.as_str()) {
                                            eprintln!(
                                                "pt-core: evidence sync error for {key}: {msg}"
                                            );
                                            last_logged_error = Some(msg);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    let published = {
                        let Ok(subs) = inner.subscriptions.lock() else {
                            break;
                        };
                        if !subs.is_active_current(&key, gen) {
                            break;
                        }
                        let cleared_status = match &event {
                            BridgeEvent::SessionHeaderUpdated { header, .. } => {
                                inner.set_persisted_reload_status(&key, header.reload_status.clone());
                                header.reload_status.is_none()
                            }
                            BridgeEvent::SessionSnapshotReplaced { snapshot, .. } => {
                                inner.set_persisted_reload_status(
                                    &key,
                                    snapshot.header.reload_status.clone(),
                                );
                                snapshot.header.reload_status.is_none()
                            }
                            _ => false,
                        };
                        inner.emit_event(event);
                        cleared_status
                    };
                    if published
                        && inner.auto_reload.on_sse_queued_cleared(&key)
                            == QueuedClearOutcome::Exhausted
                    {
                        inner.update_session_reload_status(
                            &key,
                            Some(reload_status_queued_unconfirmed_exhausted()),
                        );
                    }
                    if changed {
                        inner.emit_sessions_updated().await;
                        if inner.auto_reload.has_any_active_dirty() {
                            inner.auto_reload.notify_wake();
                        }
                    }
                }
            });
            subscriptions
                .commit_active(
                    session_key,
                    gen,
                    SubscriptionEntry {
                        subscriber,
                        control: Some(control),
                        task,
                    },
                )
                .is_ok()
        }
    };
    if !committed {
        if let Some(subscription) = subscription_opt {
            subscription.shutdown().await;
        }
        return Err(retryable_rpc_error(
            "subscription_cancelled",
            format!("subscription startup cancelled for {session_key}"),
        ));
    }

    #[cfg(test)]
    {
        let hook = inner
            .test_subscribe_after_commit
            .lock()
            .ok()
            .and_then(|slot| slot.clone());
        if let Some(hook) = hook {
            hook(session_key, gen).await;
        }
    }

    // Complete baseline summary installation BEFORE publishing baseline events and releasing
    // `ready_tx` to the live forwarding task, so live updates can never be overwritten by baseline.
    let changed = update_runtime_summary_for_gen(inner, session_key, Some(gen), summary).await;
    if changed {
        inner.emit_sessions_updated().await;
    }

    let baseline_published = {
        match inner.subscriptions.lock() {
            Ok(mut subs) if subs.is_active_current(session_key, gen) => {
                for event in baseline_events {
                    inner.emit_event(event);
                }
                subs.mark_ready(session_key, gen)
            }
            _ => false,
        }
    };
    if !baseline_published || ready_tx.send(()).is_err() {
        return Err(retryable_rpc_error(
            "subscription_cancelled",
            format!("subscription startup cancelled for {session_key}"),
        ));
    }
    start_guard.disarm();
    Ok(snapshot)
}

pub(crate) fn stopped_artifacts(dir: &Path, session_id: &str, project: &str) -> Vec<ArtifactEntry> {
    let mut artifacts = scan_scratch_artifacts(&dir.join("scratch"));
    if artifacts.is_empty() {
        return artifacts;
    }
    // Stopped snapshots have no transcript. Use the same public history and
    // completion rules as live sessions, even after a client restart.
    if let Ok(raw) = std::fs::read_to_string(dir.join("log.jsonl")) {
        let mut reducer = pt_client::SessionReducer::new(SessionMetadata::local(session_id, project));
        match crate::search::visit_log_jsonl(session_id, &raw, |item| {
            reducer.index_saved_output(&item);
        }) {
            Ok(warnings) => {
                for warning in warnings {
                    eprintln!("pt-core: {warning}");
                }
            }
            Err(err) => eprintln!("pt-core: {err}"),
        }
        reducer.mark_saved_artifacts(&mut artifacts);
    }
    artifacts
}

fn hydrate_stopped_snapshot(runtime: &SessionRuntime) -> SessionViewSnapshot {
    let summary = &runtime.summary;
    let mut title = summary.title.clone();
    let mut starred = summary.starred;
    let mut active_model = String::new();
    let mut active_facet = "execute".to_string();
    let mut cwd = summary.project_path.clone();
    let mut harness_type = summary.harness_type.clone();
    let mut session_meta: Option<Value> = None;
    if let Some(dir) = &runtime.session_dir {
        if let Ok(raw) = std::fs::read_to_string(dir.join("session.json")) {
            session_meta = serde_json::from_str::<Value>(&raw).ok();
        }
    }
    if let Some(meta) = &session_meta {
        if let Some(value) = meta
            .get("inferred_title")
            .or_else(|| meta.get("session_title"))
            .or_else(|| meta.get("title"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            title = value.to_string();
        }
        if let Some(value) = meta.get("starred").and_then(Value::as_bool) {
            starred = value;
        }
        if let Some(value) = meta
            .get("initial_model_name")
            .or_else(|| meta.get("model"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            active_model = value.to_string();
        }
        if let Some(value) = meta
            .get("initial_facet")
            .and_then(|facet| facet.get("name"))
            .or_else(|| meta.get("facet"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            active_facet = value.to_string();
        }
        if let Some(value) = meta
            .get("cwd")
            .or_else(|| meta.get("project_cwd"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            cwd = value.to_string();
        }
        if let Some(value) = meta
            .get("harness_type")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            harness_type = Some(value.to_string());
        }
    }
    if active_model.is_empty() {
        active_model = runtime
            .record
            .as_ref()
            .and_then(|record| record.model.clone())
            .unwrap_or_default();
    }
    if title.is_empty() {
        title = summary.title.clone();
    }
    if cwd.is_empty() {
        cwd = summary.project_path.clone();
    }
    let artifacts = runtime
        .session_dir
        .as_ref()
        .map(|dir| stopped_artifacts(dir, &summary.session_id, &summary.project_path))
        .unwrap_or_else(|| runtime.artifacts.clone());
    SessionViewSnapshot {
        session_key: summary.session_key.clone(),
        daemon_epoch: "stopped".to_string(),
        cursor: String::new(),
        has_older_history: false,
        oldest_history_token: None,
        header: SessionHeaderState {
            title,
            title_is_manual: false,
            starred,
            cwd: cwd.clone(),
            project_cwd: summary.project_path.clone(),
            source_control: None,
            active_facet,
            active_model,
            served_model: None,
            reasoning_effort: None,
            model_options: BTreeMap::new(),
            permission_monitor: "unknown".to_string(),
            context_usage: None,
            current_goal: None,
            notification_autodrain: false,
            notification_autodrain_known: false,
            systemic_failure: runtime
                .summary
                .activity
                .discreet_error
                .as_ref()
                .map(|msg| Value::String(msg.clone())),
            reload_status: None,
            harness_type,
        },
        catalog: SessionCatalogState {
            catalog_revision: String::new(),
            context_clear_disabled: false,
            facets: Vec::new(),
            models: Vec::new(),
            model_groups: Vec::new(),
            skills: Vec::new(),
            subagents: Vec::new(),
            mcp_servers: Vec::new(),
            plugins: Vec::new(),
        },
        fyi_updates: Vec::new(),
        queued_inputs: Vec::new(),
        interrogatives: Vec::new(),
        transcript: Vec::new(),
        attached: SessionAttachedState {
            jobs: Vec::new(),
            flags: Vec::new(),
            artifacts,
            surfaces: Vec::new(),
            todos: Vec::new(),
            active_plan: None,
        },
    }
}

async fn run_ssh_prefs_worker(
    weak: Weak<Inner>,
    mut rx: tokio::sync::mpsc::UnboundedReceiver<SshPrefsApplyRequest>,
) {
    while let Some(req) = rx.recv().await {
        let Some(inner) = weak.upgrade() else {
            break;
        };
        let generation = inner
            .next_ssh_prefs_gen
            .fetch_add(1, AtomicOrdering::SeqCst)
            + 1;
        let result = match inner.store.save_preferences(req.preferences).await {
            Ok(()) => {
                {
                    let mut fleet = inner.fleet.lock().await;
                    if generation > fleet.applied_ssh_prefs_gen {
                        fleet.applied_ssh_prefs_gen = generation;
                        fleet.ssh_hosts = req.ssh_hosts;
                    }
                }
                let _ = refresh_fleet(&inner, true).await;
                if req.sync_desktop {
                    let sessions = inner.fleet.lock().await.sessions_vec();
                    inner.sync_desktop_state(&sessions);
                }
                let hosts = inner.fleet.lock().await.hosts.clone();
                Ok(hosts)
            }
            Err(error) => Err(rpc_error("store_error", error.to_string())),
        };
        let _ = req.reply.send(result);
    }
}

async fn apply_ssh_preferences(
    inner: &Arc<Inner>,
    preferences: PartialClientPreferences,
    ssh_hosts: Vec<SshHostConfig>,
    sync_desktop: bool,
) -> Result<Vec<HostSummary>, RpcError> {
    let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
    inner
        .ssh_prefs_tx
        .send(SshPrefsApplyRequest {
            preferences,
            ssh_hosts,
            sync_desktop,
            reply: reply_tx,
        })
        .map_err(|_| rpc_error("internal_error", "ssh preferences worker stopped"))?;
    reply_rx
        .await
        .map_err(|_| rpc_error("internal_error", "ssh preferences worker cancelled"))?
}

async fn dispatch(inner: &Arc<Inner>, req: BridgeRequest) -> Result<Value, RpcError> {
    match req {
        BridgeRequest::GetBootstrap => {
            let _ = refresh_fleet(inner, false).await;
            let snapshot = build_bootstrap(inner).await?;
            encode(snapshot)
        }
        BridgeRequest::ConfigureSshHosts { hosts } => {
            let hosts = validate_ssh_hosts(hosts)?;
            let hosts = apply_ssh_preferences(
                inner,
                PartialClientPreferences {
                    ssh_hosts: Some(hosts.clone()),
                    ..PartialClientPreferences::default()
                },
                hosts,
                false,
            )
            .await?;
            encode(ConfigureSshHostsResponse { hosts })
        }
        BridgeRequest::CreateSession {
            host_id,
            project_path,
            model,
            reasoning_effort,
            facet,
            title,
            initial_prompt,
        } => {
            let trimmed_path = project_path.trim();
            if trimmed_path.is_empty() {
                return Err(rpc_error(
                    "invalid_project_path",
                    "Project path must not be empty",
                ));
            }
            let model = model.as_deref().map(str::trim).filter(|s| !s.is_empty());
            let effort = reasoning_effort
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            // Launch with the requested effort to avoid a synthetic ModelSwitch.
            // Preserve a supplied suffix and apply any separate override to the resolved model.
            let (launch_model, pending_effort) = match (model, effort) {
                (Some(m), Some(e)) if !(m.ends_with(')') && m.contains('(')) => {
                    (Some(format!("{m}({e})")), None)
                }
                _ => (model.map(str::to_owned), effort),
            };
            let gen_before_launch = inner.auto_reload.current_generation();
            let mut local_managed_discovered: Option<DiscoveredSession> = None;
            let mut runtime = if host_id == "local" {
                let expanded = expand_tilde_local(trimmed_path);
                if !expanded.is_dir() {
                    return Err(rpc_error(
                        "inaccessible_project",
                        format!("Project directory is not accessible: {}", expanded.display()),
                    ));
                }
                let canonical = std::fs::canonicalize(&expanded).unwrap_or(expanded);
                let skills_dir = inner
                    .store
                    .snapshot()
                    .preferences
                    .bundle_polytome_skills
                    .unwrap_or(true)
                    .then(|| materialize_bundled_skills(&inner.state_dir))
                    .transpose()
                    .map_err(|err| rpc_error("bundled_skills_error", format!("{err:#}")))?;
                let discovered = inner
                    .local
                    .create_session(
                        &canonical,
                        launch_model.as_deref(),
                        facet.as_deref(),
                        initial_prompt.as_deref(),
                        skills_dir.as_deref(),
                    )
                    .await
                    .map_err(fleet_error_to_rpc)?;
                if let Some(prompt) = initial_prompt
                    .as_deref()
                    .filter(|text| !text.trim().is_empty())
                {
                    inner.prompt_history.record_accepted(canonical, prompt.to_owned());
                }
                local_managed_discovered = Some(discovered.clone());
                runtime_from_local(discovered)
            } else if let Some(alias) = host_id.strip_prefix("ssh:") {
                let config = ssh_config(inner, alias).await?;
                let provider = SshHostProvider::new(config, inner.ssh_runner.clone());
                let discovered = provider
                    .create_session(
                        trimmed_path,
                        launch_model.as_deref(),
                        facet.as_deref(),
                        initial_prompt.as_deref(),
                    )
                    .await
                    .map_err(fleet_error_to_rpc)?;
                runtime_from_ssh(discovered)
            } else {
                return Err(rpc_error(
                    "invalid_argument",
                    format!("unknown host_id: {host_id}"),
                ));
            };
            let cleaned_title = title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let mut config_errors: Vec<String> = Vec::new();
            if runtime.summary.lifecycle == SessionLifecycleState::Live {
                match connect_runtime(inner, &runtime).await {
                    Ok(connection) => {
                        if let Some(ctx) = report_client_context(&connection.client).await {
                            let trimmed = ctx.harness_type.trim();
                            if !trimmed.is_empty() {
                                runtime.summary.harness_type = Some(trimmed.to_string());
                            }
                        }
                        if let Some(effort) = pending_effort {
                            let target_model = match connection.client.get_state().await {
                                Ok(st) => st.value.active_model.ok_or_else(|| {
                                    "daemon has no active model to apply reasoning effort".to_string()
                                }),
                                Err(err) => Err(format!("failed to read daemon state: {err}")),
                            };
                            match target_model {
                                Ok(m) => {
                                    if let Err(err) =
                                        apply_model(&connection.client, &m, Some(effort)).await
                                    {
                                        config_errors.push(format!(
                                            "failed to set reasoning effort: {err}"
                                        ));
                                    }
                                }
                                Err(msg) => config_errors.push(msg),
                            }
                        }
                        if let Some(explicit_title) = cleaned_title {
                            match connection.client.set_title(Some(explicit_title)).await {
                                Ok(_) => {
                                    runtime.summary.title = explicit_title.to_string();
                                }
                                Err(err) => {
                                    config_errors
                                        .push(format!("failed to set session title: {err}"));
                                }
                            }
                        }
                    }
                    Err(_) if pending_effort.is_none() && cleaned_title.is_none() => {}
                    Err(err) => {
                        config_errors.push(format!(
                            "failed to connect to new session for initial settings: {}",
                            err.message
                        ));
                    }
                }
            }
            let config_error = if config_errors.is_empty() {
                None
            } else {
                Some(config_errors.join("; "))
            };
            let session = register_session(inner, runtime).await?;
            if let Some(discovered) = local_managed_discovered {
                let initial_epoch = match discovered.daemon_client() {
                    Ok(client) => tokio::time::timeout(
                        Duration::from_millis(300),
                        client.get_sync_summary(),
                    )
                    .await
                    .ok()
                    .and_then(|res| res.ok())
                    .map(|f| f.value.daemon_epoch),
                    Err(_) => None,
                };
                inner.register_managed_local_daemon(&discovered, gen_before_launch, initial_epoch);
            }
            if !is_scratch_project(&session.project_path, &session.project_name) {
                let _ = inner
                    .store
                    .record_recent_project(
                        session.host_id.clone(),
                        session.project_path.clone(),
                        session.project_name.clone(),
                        now_ms(),
                    )
                    .await;
            }
            encode(CreateOrResumeSessionResponse {
                session,
                config_error,
            })
        }
        BridgeRequest::ResumeSession {
            host_id,
            session_id,
        } => {
            let gen_before_launch = inner.auto_reload.current_generation();
            let mut local_managed_discovered: Option<DiscoveredSession> = None;
            let _reap_block = if host_id == "local" {
                let local_key = format!("local:{session_id}");
                let guard = acquire_reap_block(inner, &local_key).await;
                #[cfg(test)]
                {
                    let hook = inner
                        .test_resume_after_reap_block
                        .lock()
                        .ok()
                        .and_then(|slot| slot.clone());
                    if let Some(hook) = hook {
                        hook(&local_key).await;
                    }
                }
                Some(guard)
            } else {
                None
            };
            let runtime = if host_id == "local" {
                let confirmed_stopped = matches!(
                    inner.local.discover_session_by_id(&session_id).await,
                    Ok(Some(d)) if d.summary.lifecycle == SessionLifecycleState::Stopped
                );
                let discovered = inner
                    .local
                    .resume_session(&session_id)
                    .await
                    .map_err(fleet_error_to_rpc)?;
                if confirmed_stopped {
                    local_managed_discovered = Some(discovered.clone());
                }
                runtime_from_local(discovered)
            } else if let Some(alias) = host_id.strip_prefix("ssh:") {
                let config = ssh_config(inner, alias).await?;
                let provider = SshHostProvider::new(config, inner.ssh_runner.clone());
                let discovered = provider
                    .resume_session(&session_id)
                    .await
                    .map_err(fleet_error_to_rpc)?;
                runtime_from_ssh(discovered)
            } else {
                return Err(rpc_error(
                    "invalid_argument",
                    format!("unknown host_id: {host_id}"),
                ));
            };
            if runtime.summary.lifecycle == SessionLifecycleState::Live {
                if let Ok(connection) = connect_runtime(inner, &runtime).await {
                    report_client_context(&connection.client).await;
                }
            }
            let session = register_session(inner, runtime).await?;
            if let Some(discovered) = local_managed_discovered {
                let initial_epoch = match discovered.daemon_client() {
                    Ok(client) => tokio::time::timeout(
                        Duration::from_millis(300),
                        client.get_sync_summary(),
                    )
                    .await
                    .ok()
                    .and_then(|res| res.ok())
                    .map(|f| f.value.daemon_epoch),
                    Err(_) => None,
                };
                inner.register_managed_local_daemon(&discovered, gen_before_launch, initial_epoch);
            }
            encode(CreateOrResumeSessionResponse {
                session,
                config_error: None,
            })
        }
        BridgeRequest::ArchiveSession {
            session_key,
            confirmed_active_work,
        } => {
            let response = archive_session(inner, &session_key, confirmed_active_work).await?;
            encode(response)
        }
        BridgeRequest::UndoArchiveSession { undo_token } => {
            let response = undo_archive_session(inner, &undo_token).await?;
            encode(response)
        }
        BridgeRequest::ListHistoricalSessions {
            host_id,
            query,
            limit,
        } => {
            let entries = list_historical_sessions(inner, host_id, query, limit).await?;
            encode(ListHistoricalSessionsResponse { entries })
        }
        BridgeRequest::ListProjects => {
            let response = list_projects(inner).await?;
            encode(response)
        }
        BridgeRequest::PickProjectFolder => {
            let path = pick_project_folder(inner).await?;
            encode(PickProjectFolderResponse { path })
        }
        BridgeRequest::CheckLocalPath { path } => {
            let expanded = expand_tilde_local(path.trim());
            let exists = expanded.exists();
            let is_dir = expanded.is_dir();
            let canonical_path = if exists {
                Some(
                    std::fs::canonicalize(&expanded)
                        .unwrap_or(expanded)
                        .to_string_lossy()
                        .to_string(),
                )
            } else {
                None
            };
            encode(CheckLocalPathResponse {
                exists,
                is_dir,
                canonical_path,
            })
        }
        BridgeRequest::RevealInFinder { path } => {
            let expanded = expand_tilde_local(path.trim());
            if !expanded.exists() {
                return Err(rpc_error(
                    "inaccessible_project",
                    format!("Local path is not accessible: {}", expanded.display()),
                ));
            }
            let canon = std::fs::canonicalize(&expanded).unwrap_or(expanded);
            let custom = inner
                .finder_opener_override
                .lock()
                .ok()
                .and_then(|g| g.clone());
            let status = if let Some(opener) = custom {
                std::process::Command::new(opener).arg(&canon).status()
            } else {
                #[cfg(target_os = "macos")]
                {
                    let mut cmd = std::process::Command::new("/usr/bin/open");
                    if !canon.is_dir() {
                        cmd.arg("-R");
                    }
                    cmd.arg(&canon).status()
                }
                #[cfg(not(target_os = "macos"))]
                {
                    let dir = if canon.is_dir() {
                        canon.as_path()
                    } else {
                        canon.parent().unwrap_or(canon.as_path())
                    };
                    std::process::Command::new("xdg-open").arg(dir).status()
                }
            };
            match status {
                Ok(s) if s.success() => encode(AckResponse::default()),
                Ok(s) => Err(rpc_error(
                    "open_failed",
                    format!("Finder opener exited with {s}"),
                )),
                Err(e) => Err(rpc_error(
                    "open_failed",
                    format!("Failed to launch Finder: {e}"),
                )),
            }
        }
        BridgeRequest::SearchProjectFiles {
            host_id,
            project_path,
            query,
            include_ignored,
            limit,
        } => {
            let response = search_project_files(
                inner,
                &host_id,
                &project_path,
                &query,
                include_ignored,
                limit,
            )
            .await?;
            encode(response)
        }
        BridgeRequest::SubscribeSession {
            session_key,
            client_epoch,
            generation,
        } => {
            let owner = ClientSubscriptionOwner::from_optional(client_epoch, generation);
            let pre_stale = inner
                .subscriptions
                .lock()
                .map(|subs| subs.is_acquire_stale(&session_key, owner))
                .unwrap_or(false);
            if pre_stale {
                return Err(rpc_error(
                    "subscription_cancelled",
                    format!("stale subscribe_session ignored for {session_key}"),
                ));
            }
            let (runtime, live_acquire) = loop {
                let mut fleet = inner.fleet.lock().await;
                if let Some(mut rx) = fleet.active_reap_waiter(&session_key) {
                    drop(fleet);
                    while !*rx.borrow() {
                        if rx.changed().await.is_err() {
                            break;
                        }
                    }
                    continue;
                }
                let runtime = fleet.sessions.get(&session_key).cloned().ok_or_else(|| {
                    rpc_error("session_not_found", format!("unknown session: {session_key}"))
                })?;
                if runtime.summary.lifecycle == SessionLifecycleState::Live {
                    let acquire = {
                        let mut subscriptions = inner.subscriptions.lock().map_err(|_| {
                            rpc_error("internal_error", "subscriptions lock poisoned")
                        })?;
                        subscriptions.acquire_for_owner(&session_key, owner)
                    };
                    break (runtime, Some(acquire));
                } else {
                    let accepted = inner
                        .subscriptions
                        .lock()
                        .map(|mut subs| subs.accept_stopped_acquire(&session_key, owner))
                        .unwrap_or(false);
                    if !accepted {
                        return Err(rpc_error(
                            "subscription_cancelled",
                            format!("stale subscribe_session ignored for {session_key}"),
                        ));
                    }
                    break (runtime, None);
                }
            };
            if let Some(acquire) = live_acquire {
                match acquire {
                    AcquireOutcome::Stale => {
                        return Err(rpc_error(
                            "subscription_cancelled",
                            format!("stale subscribe_session ignored for {session_key}"),
                        ));
                    }
                    AcquireOutcome::Reuse(sub) => {
                        inner.record_session_viewed(&session_key);
                        let snapshot = sub.snapshot();
                        report_client_context(sub.client()).await;
                        return encode(snapshot);
                    }
                    AcquireOutcome::Start { gen, prev_entry } => {
                        inner.record_session_viewed(&session_key);
                        let mut start_guard = SubscriptionStartGuard::new(
                            Arc::clone(inner),
                            session_key.clone(),
                            gen,
                        );
                        if let Some(prev) = prev_entry {
                            let seed = stop_entry_returning_seed(prev);
                            let mut fleet = inner.fleet.lock().await;
                            fleet.bg_trackers.insert(session_key.clone(), seed);
                        }
                        let start_result = start_live_subscription_claimed(
                            inner,
                            &session_key,
                            &runtime,
                            None,
                            &mut start_guard,
                        )
                        .await;
                        drop(start_guard);
                        match start_result {
                            Ok(snapshot) => encode(snapshot),
                            Err(error)
                                if error.code == "transport_error"
                                    || error.code == "session_not_live" =>
                            {
                                let _ = refresh_fleet(inner, false).await;
                                match current_runtime(inner, &session_key).await {
                                    Ok(refreshed)
                                        if refreshed.summary.lifecycle
                                            == SessionLifecycleState::Stopped =>
                                    {
                                        let snapshot = hydrate_stopped_snapshot(&refreshed);
                                        encode(snapshot)
                                    }
                                    Err(_) => {
                                        let snapshot = hydrate_stopped_snapshot(&runtime);
                                        encode(snapshot)
                                    }
                                    Ok(_) => Err(error),
                                }
                            }
                            Err(error) => Err(error),
                        }
                    }
                }
            } else {
                let snapshot = hydrate_stopped_snapshot(&runtime);
                encode(snapshot)
            }
        }
        BridgeRequest::UnsubscribeSession {
            session_key,
            client_epoch,
            generation,
        } => {
            let owner = ClientSubscriptionOwner::from_optional(client_epoch, generation);
            let release = match inner.subscriptions.lock() {
                Ok(mut subscriptions) => subscriptions.release_for_owner(&session_key, owner),
                Err(_) => ReleaseOutcome::Stale,
            };
            if let ReleaseOutcome::Released(Some(entry)) = release {
                inner.record_session_viewed(&session_key);
                let mut seed = stop_entry_returning_seed(entry);
                let mut fleet = inner.fleet.lock().await;
                if let Some(rt) = fleet.sessions.get(&session_key) {
                    if rt.summary.activity.unread_completion && !seed.activity.unread_completion() {
                        seed.activity
                            .apply(ActivityTransition::SetUnread { unread: true });
                    }
                    if !rt.summary.activity.unread_error && seed.activity.unread_error() {
                        seed.activity.apply(ActivityTransition::ClearNotifications);
                    }
                }
                fleet.bg_trackers.insert(session_key.clone(), seed);
                let gen = fleet.next_poll_gen();
                fleet.applied_poll_gens.insert(session_key.clone(), gen);
            }
            encode(UnsubscribeSessionResponse { unsubscribed: true })
        }
        BridgeRequest::SetSessionUnread {
            session_key,
            unread,
        } => {
            let changed = {
                let mut fleet = inner.fleet.lock().await;
                let Some(rt) = fleet.sessions.get_mut(&session_key) else {
                    return Err(rpc_error(
                        "unknown_session",
                        format!("unknown session: {session_key}"),
                    ));
                };
                let is_live = rt.summary.lifecycle == SessionLifecycleState::Live;
                let mut changed = false;
                if rt.summary.activity.unread_completion != unread {
                    rt.summary.activity.unread_completion = unread;
                    changed = true;
                }
                if !unread {
                    if rt.summary.activity.unread_error {
                        rt.summary.activity.unread_error = false;
                        changed = true;
                    }
                    rt.acknowledged_error = underlying_activity_error(&inner, &session_key, rt);
                }
                if is_live {
                    fleet
                        .bg_trackers
                        .entry(session_key.clone())
                        .or_default()
                        .activity
                        .apply(ActivityTransition::SetUnread { unread });
                } else if let Some(tracker) = fleet.bg_trackers.get_mut(&session_key) {
                    tracker
                        .activity
                        .apply(ActivityTransition::SetUnread { unread });
                }
                // Advance applied_poll_gens so any in-flight background poll that cloned a
                // pre-mutation tracker cannot overwrite this explicit unread change.
                let gen = fleet.next_poll_gen();
                fleet.applied_poll_gens.insert(session_key.clone(), gen);
                if let Ok(subscriptions) = inner.subscriptions.lock() {
                    if let Some(sub) = subscriptions.active_subscriber(&session_key) {
                        sub.set_unread(unread);
                    }
                }
                changed
            };
            if changed {
                inner.emit_sessions_updated().await;
            }
            if !unread {
                if let Some(handler) = inner.on_clear_session_notifications.clone() {
                    let key = session_key.clone();
                    let _ = tokio::task::spawn_blocking(move || handler(key)).await;
                }
            }
            encode(json!({ "applied": true, "unread": unread }))
        }
        BridgeRequest::LoadOlderHistory {
            session_key,
            before_token,
        } => {
            let subscriber = inner
                .subscriptions
                .lock()
                .ok()
                .and_then(|subs| subs.active_subscriber(&session_key))
                .ok_or_else(|| {
                    rpc_error(
                        "not_subscribed",
                        format!("session {session_key} is not actively subscribed"),
                    )
                })?;
            let response = subscriber
                .load_older_history(&before_token, None)
                .map_err(|_| {
                    rpc_error(
                        "stale_history_cursor",
                        "history cursor is stale after session refresh or rewind",
                    )
                })?;
            encode(response)
        }
        BridgeRequest::SendPrompt {
            session_key,
            client_draft_id,
            text,
            images,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            let image_parts = images
                .unwrap_or_default()
                .into_iter()
                .map(|image| PromptImagePart {
                    media_type: image.media_type,
                    data: image.data_base64,
                })
                .collect::<Vec<_>>();
            let submitted_at = u64::try_from(now_ms()).ok();
            let accepted = connection
                .client
                .prompt(text.clone(), image_parts)
                .await
                .map_err(client_error_to_rpc)?;
            if let Some(rt) = inner.fleet.lock().await.sessions.get_mut(&session_key) {
                rt.summary.last_user_prompt_at_ms =
                    rt.summary.last_user_prompt_at_ms.max(submitted_at);
            }
            inner.emit_sessions_updated().await;
            if !text.trim().is_empty() {
                let local_project = {
                    let fleet = inner.fleet.lock().await;
                    fleet
                        .sessions
                        .get(&session_key)
                        .filter(|rt| rt.summary.host_id == "local")
                        .map(|rt| rt.summary.project_path.clone())
                        .filter(|p| !p.trim().is_empty())
                };
                if let Some(project_path) = local_project {
                    let expanded = expand_tilde_local(&project_path);
                    inner.prompt_history.record_accepted(expanded, text);
                }
            }
            let disposition = if accepted.queued_item.is_some() {
                PromptDisposition::Queued
            } else {
                PromptDisposition::Accepted
            };
            let queue_item_id = accepted.queued_item.as_ref().map(|item| item.id.clone());
            let response = SendPromptResponse {
                client_draft_id: client_draft_id.clone(),
                disposition,
                prompt_id: Some(accepted.prompt_id),
                queue_item_id,
            };
            inner.emit_event(BridgeEvent::PromptAcknowledged {
                session_key,
                client_draft_id,
                disposition,
            });
            encode(response)
        }
        BridgeRequest::DequeueNewestPrompt {
            session_key,
            expected_item_id,
            expected_queue_revision,
        } => {
            let target_id = expected_item_id.trim();
            if target_id.is_empty() {
                return Err(rpc_error(
                    "missing_dequeue_target",
                    "dequeue_newest_prompt requires expected_item_id",
                ));
            }
            let Some(expected_rev) = expected_queue_revision else {
                return Err(rpc_error(
                    "missing_queue_revision",
                    "dequeue_newest_prompt requires expected_queue_revision",
                ));
            };
            let connection = connect_session(inner, &session_key).await?;
            let sync = connection
                .client
                .get_sync()
                .await
                .map_err(client_error_to_rpc)?;
            let live_revision = sync
                .value
                .queue
                .revision
                .parse::<u64>()
                .map_err(|_| {
                    rpc_error(
                        "invalid_queue_revision",
                        format!(
                            "daemon returned invalid queue revision: {}",
                            sync.value.queue.revision
                        ),
                    )
                })?;
            let Some(newest) = sync.value.queue.items.last() else {
                return Err(rpc_error(
                    "queue_empty",
                    "queued prompt is no longer waiting in the queue",
                ));
            };
            if newest.queue_item_id != target_id {
                return Err(rpc_error(
                    "queue_target_mismatch",
                    "newest queued prompt changed in another client; check the updated queue",
                ));
            }
            if live_revision != expected_rev {
                return Err(rpc_error(
                    "queue_revision_conflict",
                    format!(
                        "queue revision changed before dequeue (expected {expected_rev}, current {live_revision})"
                    ),
                ));
            }
            let raw = connection
                .client
                .dequeue_newest_prompt(&newest.content_preview, Some(live_revision))
                .await
                .map_err(client_error_to_rpc)?;
            let dequeued_item = raw.get("dequeued_item").and_then(|item| {
                if item.is_null() {
                    return None;
                }
                let id = item.get("id")?.as_str()?.to_string();
                let content = item.get("content")?.as_str()?.to_string();
                let images = item
                    .get("images")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|img| {
                                let media_type = img.get("media_type")?.as_str()?.to_string();
                                let data_base64 = img
                                    .get("data")
                                    .or_else(|| img.get("data_base64"))
                                    .and_then(Value::as_str)?
                                    .to_string();
                                Some(pt_bridge::Base64ImageInput {
                                    media_type,
                                    data_base64,
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                Some(DequeuedInputPayload {
                    id,
                    content,
                    images,
                })
            });
            encode(DequeueNewestPromptResponse {
                applied: true,
                dequeued_item,
            })
        }
        BridgeRequest::CancelTurn {
            session_key,
            generation,
            prompt_id,
        } => {
            let cleaned_prompt = prompt_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if generation.is_none() && cleaned_prompt.is_none() {
                return Err(rpc_error(
                    "missing_cancel_target",
                    "cancel_turn requires an active generation or prompt_id target",
                ));
            }
            let connection = connect_session(inner, &session_key).await?;
            connection
                .client
                .cancel_turn(generation, cleaned_prompt)
                .await
                .map_err(client_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::OpenExternalUrl { url } => {
            let trimmed = url.trim();
            if trimmed.is_empty()
                || trimmed
                    .chars()
                    .any(|c| c.is_control() || c.is_whitespace())
            {
                return Err(rpc_error(
                    "invalid_url",
                    "invalid URL: contains whitespace or control characters",
                ));
            }
            let (base_part, fragment_opt) = match trimmed.split_once('#') {
                Some((b, f)) => (b, Some(f)),
                None => (trimmed, None),
            };
            let uri = http::Uri::try_from(base_part)
                .map_err(|e| rpc_error("invalid_url", format!("invalid URL: {e}")))?;
            let valid_scheme = matches!(uri.scheme_str(), Some("http") | Some("https"));
            let valid_host = uri.authority().is_some_and(|auth| !auth.host().is_empty());
            if !valid_scheme || !valid_host {
                return Err(rpc_error(
                    "invalid_url",
                    "only http:// and https:// URLs may be opened externally",
                ));
            }
            let mut normalized = uri.to_string();
            if let Some(frag) = fragment_opt {
                normalized.push('#');
                normalized.push_str(frag);
            }
            let custom_opener = inner
                .external_url_opener
                .lock()
                .ok()
                .and_then(|g| g.clone());
            let skip_open = custom_opener.is_none()
                && std::env::var("PT_NO_BROWSER_OPEN")
                    .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                    .unwrap_or(false);
            if !skip_open {
                let status = if let Some(opener) = custom_opener {
                    std::process::Command::new(opener).arg(&normalized).status()
                } else {
                    #[cfg(target_os = "macos")]
                    {
                        std::process::Command::new("/usr/bin/open")
                            .arg(&normalized)
                            .status()
                    }
                    #[cfg(not(target_os = "macos"))]
                    {
                        std::process::Command::new("xdg-open")
                            .arg(&normalized)
                            .status()
                    }
                };
                match status {
                    Ok(s) if s.success() => {}
                    Ok(s) => {
                        return Err(rpc_error(
                            "open_failed",
                            format!("system browser opener exited with {s}"),
                        ));
                    }
                    Err(e) => {
                        return Err(rpc_error(
                            "open_failed",
                            format!("failed to invoke system browser opener: {e}"),
                        ));
                    }
                }
            }
            encode(AckResponse::default())
        }
        BridgeRequest::OpenInEditor {
            host_id,
            root,
            rel_path,
            line,
            editor,
        } => {
            if host_id.trim() != "local" {
                return Err(rpc_error(
                    "unsupported_remote",
                    "Not available over SSH yet",
                ));
            }
            let (_canon_root, canon_target) =
                resolve_contained_local_path(&root, &rel_path, true)?;
            let (program, args) = resolve_editor_command(
                &canon_target,
                line,
                editor.as_deref(),
                find_executable_path,
            )?;
            run_external_command(inner, &program, &args)?;
            encode(AckResponse::default())
        }
        BridgeRequest::OpenInTerminal {
            host_id,
            root,
            rel_path,
        } => {
            if host_id.trim() != "local" {
                return Err(rpc_error(
                    "unsupported_remote",
                    "Not available over SSH yet",
                ));
            }
            let (canon_root, canon_target) =
                resolve_contained_local_path(&root, rel_path.as_deref().unwrap_or(""), true)?;
            let dir = if canon_target.is_dir() {
                canon_target
            } else {
                let parent = canon_target
                    .parent()
                    .ok_or_else(|| {
                        rpc_error("path_outside_root", "cannot resolve parent directory")
                    })?
                    .to_path_buf();
                if !parent.starts_with(&canon_root) {
                    return Err(rpc_error(
                        "path_outside_root",
                        "parent directory escapes workspace root",
                    ));
                }
                parent
            };
            #[cfg(target_os = "macos")]
            let (program, args) = (
                "/usr/bin/open",
                vec![
                    "-a".to_string(),
                    "Terminal".to_string(),
                    dir.to_string_lossy().into_owned(),
                ],
            );
            #[cfg(not(target_os = "macos"))]
            let (program, args) = (
                "x-terminal-emulator",
                vec![
                    "--working-directory".to_string(),
                    dir.to_string_lossy().into_owned(),
                ],
            );
            run_external_command(inner, program, &args)?;
            encode(AckResponse::default())
        }
        BridgeRequest::BackgroundCurrentTool { session_key } => {
            let connection = connect_session(inner, &session_key).await?;
            let value = connection
                .client
                .background_current_tool()
                .await
                .map_err(client_error_to_rpc)?;
            let promoted_job_handle = value
                .get("promoted_job_handle")
                .and_then(Value::as_str)
                .map(str::to_string);
            encode(BackgroundCurrentToolResponse {
                promoted_job_handle,
            })
        }
        BridgeRequest::RespondInterrogative {
            session_key,
            interrogative_id,
            response,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            connection
                .client
                .respond_interrogative_value(&interrogative_id, response)
                .await
                .map_err(client_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::SetFacet { session_key, facet } => {
            let connection = connect_session(inner, &session_key).await?;
            connection
                .client
                .set_facet(&facet)
                .await
                .map_err(client_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::SetModel {
            session_key,
            model,
            reasoning_effort,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            apply_model(&connection.client, &model, reasoning_effort.as_deref())
                .await
                .map_err(client_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::SetModelOption {
            session_key,
            key,
            value,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            connection
                .client
                .set_model_option(&key, value)
                .await
                .map_err(client_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::SetPermissionMonitor { session_key, mode } => {
            let connection = connect_session(inner, &session_key).await?;
            connection
                .client
                .set_permission_monitor(&mode)
                .await
                .map_err(client_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::SetTitle { session_key, title } => {
            let connection = connect_session(inner, &session_key).await?;
            let new_title = title.clone();
            connection
                .client
                .set_title(title.as_deref())
                .await
                .map_err(client_error_to_rpc)?;
            if let Some(title) = new_title {
                let mut fleet = inner.fleet.lock().await;
                if let Some(runtime) = fleet.sessions.get_mut(&session_key) {
                    runtime.summary.title = title;
                }
            }
            invalidate_local_search_index(inner, &session_key).await;
            inner.emit_sessions_updated().await;
            encode(AckResponse::default())
        }
        BridgeRequest::ToggleStar { session_key } => {
            let connection = connect_session(inner, &session_key).await?;
            let response = connection
                .client
                .toggle_star()
                .await
                .map_err(client_error_to_rpc)?;
            {
                let mut fleet = inner.fleet.lock().await;
                if let Some(runtime) = fleet.sessions.get_mut(&session_key) {
                    runtime.summary.starred = response.starred;
                }
            }
            inner.emit_sessions_updated().await;
            encode(response)
        }
        BridgeRequest::ClearContext { session_key } => {
            let connection = connect_session(inner, &session_key).await?;
            connection
                .client
                .clear_context()
                .await
                .map_err(client_error_to_rpc)?;
            invalidate_local_search_index(inner, &session_key).await;
            encode(AckResponse::default())
        }
        BridgeRequest::CompactContext {
            session_key,
            instructions,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            let response = connection
                .client
                .compact_context(instructions.as_deref())
                .await
                .map_err(client_error_to_rpc)?;
            invalidate_local_search_index(inner, &session_key).await;
            encode(response)
        }
        BridgeRequest::CancelCompact {
            session_key,
            compaction_id,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            connection
                .client
                .cancel_compact(&compaction_id)
                .await
                .map_err(client_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::RewindSession {
            session_key,
            target_id,
            to_message_index,
            domains,
            reask_question_call_id,
        } => {
            let (runtime, expected_identity, expected_gen) = {
                let mut captured = {
                    let fleet = inner.fleet.lock().await;
                    if let (Some(rt), Some(id)) = (
                        fleet.sessions.get(&session_key).cloned(),
                        fleet.session_identity(&session_key),
                    ) {
                        let subs = inner.subscriptions.lock().map_err(|_| {
                            rpc_error("internal_error", "subscriptions lock poisoned")
                        })?;
                        Some((rt, id, subs.generations.get(&session_key).copied()))
                    } else {
                        None
                    }
                };
                if captured.is_none() {
                    let _ = refresh_fleet(inner, false).await;
                    let fleet = inner.fleet.lock().await;
                    if let (Some(rt), Some(id)) = (
                        fleet.sessions.get(&session_key).cloned(),
                        fleet.session_identity(&session_key),
                    ) {
                        let subs = inner.subscriptions.lock().map_err(|_| {
                            rpc_error("internal_error", "subscriptions lock poisoned")
                        })?;
                        captured = Some((rt, id, subs.generations.get(&session_key).copied()));
                    }
                }
                captured.ok_or_else(|| {
                    rpc_error("unknown_session", format!("unknown session: {session_key}"))
                })?
            };
            let connection = connect_runtime(inner, &runtime).await?;
            connection
                .client
                .rewind(
                    target_id.as_deref(),
                    to_message_index,
                    domains,
                    reask_question_call_id.as_deref(),
                )
                .await
                .map_err(client_error_to_rpc)?;
            drop(connection);
            invalidate_local_search_index(inner, &session_key).await;
            #[cfg(test)]
            {
                let hook = inner
                    .test_rewind_after_invalidate
                    .lock()
                    .ok()
                    .and_then(|slot| slot.clone());
                if let Some(hook) = hook {
                    hook(&session_key).await;
                }
            }
            let (refreshed, claimed, prev_entry) = {
                let fleet = inner.fleet.lock().await;
                let current_rt = fleet.sessions.get(&session_key).cloned();
                let identity_matches =
                    fleet.session_identity(&session_key).as_ref() == Some(&expected_identity);
                let mut subs = inner
                    .subscriptions
                    .lock()
                    .map_err(|_| rpc_error("internal_error", "subscriptions lock poisoned"))?;
                let gen_matches = subs.generations.get(&session_key).copied() == expected_gen;
                if identity_matches && gen_matches {
                    let current_owner = subs.client_owners.get(&session_key).copied();
                    if let Some(live_rt) = current_rt
                        .as_ref()
                        .filter(|rt| rt.summary.lifecycle == SessionLifecycleState::Live)
                        .cloned()
                    {
                        if subs.has_subscription_intent(&session_key) {
                            let (gen, prev) = subs.claim_start(&session_key);
                            let guard = SubscriptionStartGuard::new(
                                Arc::clone(inner),
                                session_key.clone(),
                                gen,
                            );
                            (
                                current_rt,
                                Some((live_rt, expected_identity, current_owner, guard)),
                                prev,
                            )
                        } else {
                            let prev = subs.invalidate_and_remove(&session_key);
                            (current_rt, None, prev)
                        }
                    } else {
                        let prev = subs.invalidate_and_remove(&session_key);
                        (current_rt, None, prev)
                    }
                } else {
                    (current_rt, None, None)
                }
            };
            if let Some(prev) = prev_entry {
                prev.task.abort();
            }
            let refreshed = match refreshed {
                Some(rt) => rt,
                None => current_runtime(inner, &session_key).await?,
            };
            if let Some((live_rt, live_id, owner, start_guard)) = claimed {
                let (done_tx, done_rx) = tokio::sync::oneshot::channel();
                tokio::spawn(run_auto_resubscribe(
                    Arc::clone(inner),
                    session_key.clone(),
                    live_rt,
                    live_id,
                    owner,
                    start_guard,
                    SnapshotReplaceReason::Rewind,
                    Some(done_tx),
                ));
                match done_rx.await {
                    Ok(Ok(Some(snapshot))) => encode(snapshot),
                    Ok(Ok(None)) => encode(hydrate_stopped_snapshot(&refreshed)),
                    Ok(Err(err)) => Err(err),
                    Err(_) => Err(rpc_error(
                        "internal_error",
                        format!("rewind resubscribe task terminated unexpectedly for {session_key}"),
                    )),
                }
            } else {
                let snapshot = hydrate_stopped_snapshot(&refreshed);
                encode(snapshot)
            }
        }
        BridgeRequest::LspStatus { session_key } => {
            let connection = connect_session(inner, &session_key).await?;
            let response = connection
                .client
                .get_lsp_status()
                .await
                .map_err(client_error_to_rpc)?;
            encode(response)
        }
        BridgeRequest::GetEffectiveTools { session_key, facet } => {
            let connection = connect_session(inner, &session_key).await?;
            let response = connection
                .client
                .get_tools_effective(facet.as_deref())
                .await
                .map_err(client_error_to_rpc)?;
            encode(response)
        }
        BridgeRequest::GoalControl {
            session_key,
            action,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            let result = match action {
                GoalControlAction::Set { text } => connection.client.set_goal(&text).await,
                GoalControlAction::Pause => connection.client.pause_goal().await,
                GoalControlAction::Resume => connection.client.resume_goal().await,
                GoalControlAction::Clear => connection.client.clear_goal().await,
            };
            result.map_err(client_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::SetAutodrain {
            session_key,
            enabled,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            let response = connection
                .client
                .set_notification_autodrain(enabled)
                .await
                .map_err(client_error_to_rpc)?;
            encode(response)
        }
        BridgeRequest::ReloadDaemon { session_key } => {
            let response = reload_session_daemon(inner, &session_key).await?;
            encode(response)
        }
        BridgeRequest::ResetShell { session_key } => {
            let connection = connect_session(inner, &session_key).await?;
            connection
                .client
                .reset_shell()
                .await
                .map_err(client_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::RunLocalShell {
            session_key,
            command,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            let response = connection
                .client
                .local_shell(&command)
                .await
                .map_err(client_error_to_rpc)?;
            encode(response)
        }
        BridgeRequest::McpControl {
            session_key,
            server_name,
            action,
            callback_url,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            let response = client_mcp_control(
                &connection.client,
                &server_name,
                action,
                callback_url.as_deref(),
            )
            .await?;
            encode(response)
        }
        BridgeRequest::DeleteTodo {
            session_key,
            todo_id,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            connection
                .client
                .delete_todo(&todo_id)
                .await
                .map_err(client_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::ExportSession {
            session_key,
            format,
        } => {
            let runtime = current_runtime(inner, &session_key).await?;
            if runtime.ssh_alias.is_some() {
                return Err(rpc_error(
                    "unsupported_host",
                    "Session export is only available for local sessions",
                ));
            }
            let fleet_format = match format {
                ExportSessionFormat::Html => pt_fleet::ExportSessionFormat::Html,
                ExportSessionFormat::Tar => pt_fleet::ExportSessionFormat::Tar,
            };
            let out_dir = inner.state_dir.join("exports");
            let path = inner
                .local
                .export_session(&runtime.summary.session_id, &out_dir, fleet_format)
                .await
                .map_err(fleet_error_to_rpc)?;
            encode(ExportSessionResponse {
                saved_path: path.to_string_lossy().into_owned(),
                format,
            })
        }
        BridgeRequest::GetJobDetail {
            session_key,
            handle,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            let fetched = connection
                .client
                .get_job_detail_fetched(&handle)
                .await
                .map_err(client_error_to_rpc)?;
            for diagnostic in fetched.diagnostics {
                inner.emit_event(BridgeEvent::SessionUnknownWire {
                    session_key: session_key.clone(),
                    diagnostic,
                });
            }
            encode(fetched.value)
        }
        BridgeRequest::GetJobOutput {
            session_key,
            handle,
            stream,
            page_token,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            let response = connection
                .client
                .get_job_output(&handle, stream, page_token.as_deref())
                .await
                .map_err(client_error_to_rpc)?;
            encode(response)
        }
        BridgeRequest::GetJobResult {
            session_key,
            handle,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            let response = connection
                .client
                .get_job_result(&handle)
                .await
                .map_err(client_error_to_rpc)?;
            encode(response)
        }
        BridgeRequest::CancelJob {
            session_key,
            handle,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            connection
                .client
                .cancel_job(&handle)
                .await
                .map_err(client_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::GetSubagentHistory {
            session_key,
            handle,
            offset,
            limit,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            let (page_raw, truncated) = connection
                .client
                .get_subagent_history_raw(&handle, offset, limit)
                .await
                .map_err(client_error_to_rpc)?;
            let req_offset = offset.unwrap_or(0);
            let cache_key = (session_key, handle.clone());
            let response = {
                let mut cache = inner
                    .subagent_history_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                cache.project_page(cache_key, &handle, req_offset, &page_raw, truncated)
            };
            encode(response)
        }
        BridgeRequest::SearchSessionFiles {
            session_key,
            query,
            include_ignored,
            limit,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            let response = connection
                .client
                .search_files(&query, None, include_ignored, limit)
                .await
                .map_err(client_error_to_rpc)?;
            encode(response)
        }
        BridgeRequest::ReadVfs { session_key, path } => {
            let key = match session_key {
                Some(key) => key,
                None => first_live_session_key(inner).await.ok_or_else(|| {
                    rpc_error("unknown_session", "no active session for VFS read")
                })?,
            };
            let connection = connect_session(inner, &key).await?;
            let response = connection
                .client
                .read_vfs(&path)
                .await
                .map_err(client_error_to_rpc)?;
            encode(response)
        }
        BridgeRequest::ReadLocalImage { session_key, path } => {
            let connection = connect_session(inner, &session_key).await?;
            let response = connection
                .client
                .get_local_image(&path)
                .await
                .map_err(client_error_to_rpc)?;
            encode(response)
        }
        BridgeRequest::ReadAttachment {
            session_key,
            artifact_id,
            offset,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            let response = connection
                .client
                .get_attachment(&artifact_id, offset)
                .await
                .map_err(client_error_to_rpc)?;
            encode(response)
        }
        BridgeRequest::OpenArtifactTicket {
            session_key,
            target,
            enable_pointing_overlay,
            inline_embed,
        } => {
            let ticket = open_artifact_ticket(
                inner,
                session_key,
                target,
                enable_pointing_overlay,
                inline_embed,
            )
            .await?;
            encode(ticket)
        }
        BridgeRequest::RevokeArtifactTicket { sandbox_url } => {
            inner.sandbox.revoke_by_url(&sandbox_url);
            encode(AckResponse::default())
        }
        BridgeRequest::ListVcsWorkspaces { session_key } => {
            let runtime = current_runtime(inner, &session_key).await?;
            let path = &runtime.summary.project_path;
            let names = if let Some(alias) = &runtime.ssh_alias {
                let config = ssh_config(inner, alias).await?;
                SshHostProvider::new(config, inner.ssh_runner.clone())
                    .list_vcs_workspaces(path)
                    .await
            } else {
                pt_fleet::list_vcs_workspaces(path).await
            };
            encode(names.map_err(fleet_error_to_rpc)?)
        }
        BridgeRequest::GetVcsStatus {
            session_key,
            workspace,
        } => {
            let runtime = current_runtime(inner, &session_key).await?;
            let response = if let Some(alias) = &runtime.ssh_alias {
                let config = ssh_config(inner, alias).await?;
                let provider = SshHostProvider::new(config, inner.ssh_runner.clone());
                provider
                    .vcs_status(&runtime.summary.project_path, workspace.as_deref())
                    .await
                    .map_err(fleet_error_to_rpc)?
            } else {
                get_vcs_status_in_workspace(&runtime.summary.project_path, workspace.as_deref())
                    .await
                    .map_err(fleet_error_to_rpc)?
            };
            encode(response)
        }
        BridgeRequest::GetVcsDiff {
            session_key,
            spec,
            paths,
            workspace,
        } => {
            let runtime = current_runtime(inner, &session_key).await?;
            let document = if let Some(alias) = &runtime.ssh_alias {
                let config = ssh_config(inner, alias).await?;
                let provider = SshHostProvider::new(config, inner.ssh_runner.clone());
                provider
                    .vcs_diff(
                        &runtime.summary.project_path,
                        workspace.as_deref(),
                        &spec,
                        paths.as_deref(),
                    )
                    .await
                    .map_err(fleet_error_to_rpc)?
            } else {
                get_vcs_diff_in_workspace(
                    &runtime.summary.project_path,
                    workspace.as_deref(),
                    &spec,
                    paths.as_deref(),
                )
                .await
                .map_err(fleet_error_to_rpc)?
            };
            encode(document)
        }
        BridgeRequest::GetVcsFileLines {
            session_key,
            snapshot,
            side,
            path,
            start_line,
            end_line,
            workspace,

        } => {
            let runtime = current_runtime(inner, &session_key).await?;
            let response = if let Some(alias) = &runtime.ssh_alias {
                let config = ssh_config(inner, alias).await?;
                let provider = SshHostProvider::new(config, inner.ssh_runner.clone());
                provider
                    .vcs_file_lines(
                        &runtime.summary.project_path,
                        workspace.as_deref(),
                        &snapshot,
                        side,
                        &path,
                        start_line..=end_line,
                    )
                    .await
                    .map_err(fleet_error_to_rpc)?
            } else {
                vcs_file_lines_in_workspace(
                    &runtime.summary.project_path,
                    workspace.as_deref(),
                    &snapshot,
                    side,
                    &path,
                    start_line,
                    end_line,
                )
                .await
                .map_err(fleet_error_to_rpc)?
            };
            encode(response)
        }
        BridgeRequest::ListFeedbackArtifacts { session_key } => {
            let connection = connect_session(inner, &session_key).await?;
            let response = connection
                .client
                .get_feedback_artifacts()
                .await
                .map_err(client_error_to_rpc)?;
            encode(response)
        }
        BridgeRequest::SubmitFeedbackReport {
            session_key,
            message,
            artifact_ids,
            images,
        } => {
            let connection = connect_session(inner, &session_key).await?;
            let images = images.unwrap_or_default();
            let response = connection
                .client
                .submit_feedback_report(&message, &artifact_ids, &images)
                .await
                .map_err(client_error_to_rpc)?;
            encode(response)
        }
        BridgeRequest::PutClientStoreEntry {
            namespace,
            key,
            value,
        } => {
            inner
                .store
                .put_entry(namespace, key, value)
                .await
                .map_err(|error| rpc_error("store_error", error.to_string()))?;
            encode(SavedAckResponse { saved: true })
        }
        BridgeRequest::SavePreferences { mut preferences } => {
            let ssh_hosts_update = match preferences.ssh_hosts.take() {
                Some(hosts) => {
                    let validated = validate_ssh_hosts(hosts)?;
                    preferences.ssh_hosts = Some(validated.clone());
                    Some(validated)
                }
                None => None,
            };
            if let Some(hosts) = ssh_hosts_update {
                apply_ssh_preferences(inner, preferences, hosts, true).await?;
            } else {
                inner
                    .store
                    .save_preferences(preferences)
                    .await
                    .map_err(|error| rpc_error("store_error", error.to_string()))?;
                let sessions = inner.fleet.lock().await.sessions_vec();
                inner.sync_desktop_state(&sessions);
            }
            encode(SavedAckResponse { saved: true })
        }
        BridgeRequest::FsList { target, rel_path } => {
            let (fs, root) = resolve_fs_target(inner, &target).await?;
            encode(fs.list(&root, &rel_path).await.map_err(host_fs_error_to_rpc)?)
        }
        BridgeRequest::FsRead {
            target,
            rel_path,
            max_bytes,
        } => {
            let (fs, root) = resolve_fs_target(inner, &target).await?;
            let resp = fs
                .read_text(&root, &rel_path, max_bytes.map(|v| v as usize))
                .await
                .map_err(host_fs_error_to_rpc)?;
            encode(resp)
        }
        BridgeRequest::FsWrite {
            target,
            rel_path,
            content,
            expected_sha256,
        } => {
            let (fs, root) = resolve_fs_target(inner, &target).await?;
            let resp = fs
                .write_text_cas(&root, &rel_path, &content, expected_sha256.as_deref())
                .await
                .map_err(host_fs_error_to_rpc)?;
            encode(resp)
        }
        BridgeRequest::FsReadImage {
            target,
            rel_path,
            max_bytes,
        } => {
            let (fs, root) = resolve_fs_target(inner, &target).await?;
            let resp = fs
                .read_image(&root, &rel_path, max_bytes.map(|v| v as usize))
                .await
                .map_err(host_fs_error_to_rpc)?;
            encode(resp)
        }
        BridgeRequest::FsCatalog {
            target,
            max_entries,
        } => {
            let (fs, root) = resolve_fs_target(inner, &target).await?;
            let resp = fs
                .catalog(&root, max_entries.map(|v| v as usize))
                .await
                .map_err(host_fs_error_to_rpc)?;
            encode(resp)
        }
        BridgeRequest::FsWatchStart { target, paths } => {
            let (host, root) = resolve_fs_host_and_root(inner, &target).await?;
            let watcher = Arc::clone(&inner.watcher);
            let resp = tokio::task::spawn_blocking(move || watcher.start(&host, &root, &paths))
                .await
                .map_err(|err| rpc_error("io_error", format!("fs watch start failed: {err}")))?
                .map_err(watcher_error_to_rpc)?;
            encode(resp)
        }
        BridgeRequest::FsWatchUpdate { watch_id, paths } => {
            let watcher = Arc::clone(&inner.watcher);
            tokio::task::spawn_blocking(move || watcher.update(&watch_id, &paths))
                .await
                .map_err(|err| rpc_error("io_error", format!("fs watch update failed: {err}")))?
                .map_err(watcher_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::FsWatchStop { watch_id } => {
            let watcher = Arc::clone(&inner.watcher);
            tokio::task::spawn_blocking(move || watcher.stop(&watch_id))
                .await
                .map_err(|err| rpc_error("io_error", format!("fs watch stop failed: {err}")))?
                .map_err(watcher_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::TerminalCreate {
            session_key,
            host_id,
            project_root,
            cwd,
            cols,
            rows,
        } => {
            let root = resolve_terminal_target(
                inner,
                &session_key,
                host_id.as_deref(),
                project_root.as_deref(),
            )
            .await?;
            let pty = Arc::clone(&inner.pty);
            let info = tokio::task::spawn_blocking(move || {
                pty.create(&session_key, &root, cwd.as_deref(), cols, rows)
            })
            .await
            .map_err(|err| rpc_error("io_error", format!("terminal create task failed: {err}")))?
            .map_err(pty_error_to_rpc)?;
            encode(info)
        }
        BridgeRequest::TerminalWrite {
            terminal_id,
            data,
            data_base64,
        } => {
            let bytes = match (data, data_base64) {
                (Some(text), None) => text.into_bytes(),
                (None, Some(b64)) => BASE64
                    .decode(b64)
                    .map_err(|err| rpc_error("invalid_argument", format!("invalid base64: {err}")))?,
                _ => {
                    return Err(rpc_error(
                        "invalid_argument",
                        "exactly one of data or data_base64 is required",
                    ));
                }
            };
            let pty = Arc::clone(&inner.pty);
            tokio::task::spawn_blocking(move || pty.write(&terminal_id, &bytes))
                .await
                .map_err(|err| rpc_error("io_error", format!("terminal write task failed: {err}")))?
                .map_err(pty_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::TerminalResize {
            terminal_id,
            cols,
            rows,
        } => {
            let pty = Arc::clone(&inner.pty);
            tokio::task::spawn_blocking(move || pty.resize(&terminal_id, cols, rows))
                .await
                .map_err(|err| rpc_error("io_error", format!("terminal resize task failed: {err}")))?
                .map_err(pty_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::TerminalClose { terminal_id } => {
            let pty = Arc::clone(&inner.pty);
            tokio::task::spawn_blocking(move || pty.close(&terminal_id))
                .await
                .map_err(|err| rpc_error("io_error", format!("terminal close task failed: {err}")))?
                .map_err(pty_error_to_rpc)?;
            encode(AckResponse::default())
        }
        BridgeRequest::TerminalList { session_key } => {
            let terminals = inner.pty.list(&session_key);
            encode(TerminalListResponse { terminals })
        }
        BridgeRequest::TerminalAttach { terminal_id } => {
            let pty = Arc::clone(&inner.pty);
            let attached = tokio::task::spawn_blocking(move || pty.attach(&terminal_id))
                .await
                .map_err(|err| rpc_error("io_error", format!("terminal attach task failed: {err}")))?
                .map_err(pty_error_to_rpc)?;
            encode(attached)
        }
        BridgeRequest::SessionEvidence { session_key } => {
            let live_subscriber = inner
                .subscriptions
                .lock()
                .ok()
                .and_then(|subs| subs.active_subscriber(&session_key));
            let mut entries = if let Some(subscriber) = live_subscriber {
                subscriber.evidence()
            } else {
                inner.store.session_evidence(&session_key)
            };
            let session_scope = {
                let fleet = inner.fleet.lock().await;
                fleet
                    .sessions
                    .get(&session_key)
                    .map(|rt| (rt.summary.host_id.clone(), rt.summary.project_path.clone()))
            };
            if let Some((host_id, project_path)) = session_scope {
                entries = pt_client::filter_contained_evidence(&entries, &host_id, &project_path);
            }
            encode(SessionEvidenceResponse {
                session_key,
                entries,
            })
        }
        BridgeRequest::ResolveTranscriptPaths {
            target,
            turn_index,
            prompt_id,
            candidates,
        } => {
            let (host, root) = resolve_fs_host_and_root(inner, &target).await?;
            let evidence = if let Some(session_key) = target.session_key.as_deref() {
                let live_subscriber = inner
                    .subscriptions
                    .lock()
                    .ok()
                    .and_then(|subs| subs.active_subscriber(session_key));
                if let Some(subscriber) = live_subscriber {
                    subscriber.evidence()
                } else {
                    inner.store.session_evidence(session_key)
                }
            } else {
                Vec::new()
            };
            let resp = crate::file_links::resolve_transcript_paths(
                &host,
                &root,
                &evidence,
                turn_index,
                prompt_id.as_deref(),
                &candidates,
            )
            .await
            .map_err(host_fs_error_to_rpc)?;
            encode(resp)
        }
        BridgeRequest::SearchConversations {
            query,
            limit,
            request_stream,
        } => {
            let search = Arc::clone(&inner.search);
            let cancel_token = request_stream
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|stream| search.next_search_token(stream));
            let response = tokio::task::spawn_blocking(move || {
                search.search_with_token(&query, limit, cancel_token.as_ref())
            })
                .await
                .map_err(|err| RpcError {
                    code: "search_failed".to_string(),
                    message: format!("conversation search task failed: {err}"),
                    http_status: None,
                    retryable: Some(true),
                    raw: None,
                })?
                .map_err(|err| RpcError {
                    code: "search_failed".to_string(),
                    message: err.to_string(),
                    http_status: None,
                    retryable: Some(false),
                    raw: None,
                })?;
            encode(response)
        }
        BridgeRequest::GetPromptHistory {
            project_path,
            host_id,
        } => {
            ensure_local_host(host_id.as_deref())?;
            let trimmed = project_path.trim();
            if trimmed.is_empty() {
                return Err(rpc_error(
                    "invalid_argument",
                    "project_path must not be empty",
                ));
            }
            let expanded = expand_tilde_local(trimmed);
            let store = inner.prompt_history.clone();
            let resp = tokio::task::spawn_blocking(move || store.read(&expanded))
                .await
                .map_err(|err| rpc_error("internal_error", err.to_string()))?;
            encode(resp)
        }
        BridgeRequest::AppendPromptHistory {
            project_path,
            text,
            host_id,
        } => {
            ensure_local_host(host_id.as_deref())?;
            let trimmed = project_path.trim();
            if trimmed.is_empty() {
                return Err(rpc_error(
                    "invalid_argument",
                    "project_path must not be empty",
                ));
            }
            let expanded = expand_tilde_local(trimmed);
            let store = inner.prompt_history.clone();
            let resp = tokio::task::spawn_blocking(move || store.append(&expanded, &text))
                .await
                .map_err(|err| rpc_error("internal_error", err.to_string()))??;
            encode(resp)
        }
        BridgeRequest::ShowDesktopNotification {
            title,
            subtitle,
            body,
            session_key,
            sound,
            require_interaction,
        } => {
            let delivered_native = if let Some(handler) = inner.on_desktop_notification.clone() {
                let req = DesktopNotificationRequest {
                    title,
                    subtitle,
                    body,
                    session_key,
                    sound,
                    require_interaction,
                };
                tokio::task::spawn_blocking(move || handler(req))
                    .await
                    .unwrap_or(false)
            } else {
                false
            };
            encode(ShowDesktopNotificationResponse { delivered_native })
        }
        BridgeRequest::ClearSessionNotifications { session_key } => {
            let changed = {
                let mut fleet = inner.fleet.lock().await;
                let mut changed = false;
                let has_session = if let Some(rt) = fleet.sessions.get_mut(&session_key) {
                    if rt.summary.activity.unread_error {
                        rt.summary.activity.unread_error = false;
                        changed = true;
                    }
                    rt.acknowledged_error = underlying_activity_error(&inner, &session_key, rt);
                    true
                } else {
                    false
                };
                if has_session {
                    if let Some(tracker) = fleet.bg_trackers.get_mut(&session_key) {
                        tracker
                            .activity
                            .apply(ActivityTransition::ClearNotifications);
                    }
                    // Advance applied_poll_gens so an in-flight background poll with a stale
                    // unacknowledged error cannot resurrect unread_error.
                    let gen = fleet.next_poll_gen();
                    fleet.applied_poll_gens.insert(session_key.clone(), gen);
                }
                if let Ok(subscriptions) = inner.subscriptions.lock() {
                    if let Some(sub) = subscriptions.active_subscriber(&session_key) {
                        sub.clear_notifications();
                    }
                }
                changed
            };
            if changed {
                inner.emit_sessions_updated().await;
            }
            if let Some(handler) = inner.on_clear_session_notifications.clone() {
                let key = session_key.clone();
                let _ = tokio::task::spawn_blocking(move || handler(key)).await;
            }
            encode(ClearSessionNotificationsResponse { cleared: true })
        }
        BridgeRequest::PreviewNotificationSound { sound } => {
            let played = if sound.trim().eq_ignore_ascii_case("none") {
                false
            } else if let Some(handler) = inner.on_preview_notification_sound.clone() {
                tokio::task::spawn_blocking(move || handler(sound))
                    .await
                    .unwrap_or(false)
            } else {
                false
            };
            encode(PreviewNotificationSoundResponse { played })
        }
        BridgeRequest::SetDirtyBufferCount { count } => {
            if let Ok(mut state) = inner.quit_state.lock() {
                state.dirty_buffer_count = count;
                state.dirty_buffer_sync_seq += 1;
                state.unresponsive_quit_armed_until = None;
            }
            encode(AckResponse::default())
        }
        BridgeRequest::AckQuitProbe { probe_gen } => {
            let response = {
                let mut state = inner
                    .quit_state
                    .lock()
                    .map_err(|_| rpc_error("internal_error", "quit state lock poisoned"))?;
                let req_gen = probe_gen.filter(|&g| g > 0);
                if !state.is_quitting {
                    if let (Some(req_gen), Some(active)) = (req_gen, state.active_probe.as_mut()) {
                        if active.gen == req_gen {
                            active.acked = true;
                            state.dirty_buffer_sync_seq += 1;
                            state.unresponsive_quit_armed_until = None;
                            AckQuitProbeResponse {
                                acknowledged: true,
                                probe_gen: req_gen,
                            }
                        } else {
                            AckQuitProbeResponse {
                                acknowledged: false,
                                probe_gen: active.gen,
                            }
                        }
                    } else {
                        AckQuitProbeResponse {
                            acknowledged: false,
                            probe_gen: state
                                .active_probe
                                .map(|p| p.gen)
                                .unwrap_or(state.next_probe_gen),
                        }
                    }
                } else {
                    AckQuitProbeResponse {
                        acknowledged: false,
                        probe_gen: state.next_probe_gen,
                    }
                }
            };
            encode(response)
        }
        BridgeRequest::ConfirmQuit { probe_gen } => {
            {
                let mut state = inner
                    .quit_state
                    .lock()
                    .map_err(|_| rpc_error("internal_error", "quit state lock poisoned"))?;
                let req_gen = probe_gen.filter(|&g| g > 0);
                let authorized = !state.is_quitting
                    && req_gen.is_some_and(|g| state.active_probe.is_some_and(|p| p.gen == g));
                if !authorized {
                    return Err(rpc_error(
                        "quit_cancelled",
                        "Quit request was cancelled or superseded.",
                    ));
                }
                state.is_quitting = true;
                state.active_probe = None;
                state.dirty_buffer_count = 0;
                state.dirty_buffer_sync_seq += 1;
                state.unresponsive_quit_armed_until = None;
            }
            if let Some(handler) = inner.on_confirm_quit.clone() {
                let _ = tokio::task::spawn_blocking(move || handler()).await;
            }
            encode(AckResponse::default())
        }
        BridgeRequest::HideWindow => {
            let hidden = if let Some(handler) = inner.on_hide_window.clone() {
                tokio::task::spawn_blocking(move || handler())
                    .await
                    .unwrap_or(false)
            } else {
                false
            };
            encode(HideWindowResponse { hidden })
        }
        BridgeRequest::SyncMenuAccelerators {
            accelerators,
            epoch,
            generation,
        } => {
            let (effective_epoch, effective_gen) = {
                let mut watermark = inner
                    .menu_accel_sync_watermark
                    .lock()
                    .unwrap_or_else(|err| err.into_inner());
                let client_epoch = epoch.unwrap_or(0);
                let incoming = match generation {
                    Some(client_gen) => (client_epoch, client_gen),
                    None => {
                        if client_epoch < watermark.0 {
                            return encode(AckResponse::default());
                        }
                        let next_gen = if client_epoch == watermark.0 {
                            watermark.1.saturating_add(1)
                        } else {
                            1
                        };
                        (client_epoch, next_gen)
                    }
                };
                if incoming < *watermark {
                    return encode(AckResponse::default());
                }
                *watermark = incoming;
                incoming
            };
            if let Some(handler) = inner.on_sync_menu_accelerators.clone() {
                let _ = tokio::task::spawn_blocking(move || {
                    handler(effective_epoch, effective_gen, accelerators)
                })
                .await;
            }
            encode(AckResponse::default())
        }
        BridgeRequest::GetUpdateState => {
            let snapshot = if let Some(handler) = inner.on_get_update_state.clone() {
                tokio::task::spawn_blocking(move || handler())
                    .await
                    .unwrap_or_else(|_| default_disabled_update_state())
            } else {
                default_disabled_update_state()
            };
            encode(snapshot)
        }
        BridgeRequest::CheckForUpdate => {
            let snapshot = if let Some(handler) = inner.on_check_for_update.clone() {
                tokio::task::spawn_blocking(move || handler())
                    .await
                    .map_err(|_| rpc_error("internal_error", "update check task failed"))??
            } else {
                default_disabled_update_state()
            };
            encode(snapshot)
        }
        BridgeRequest::InstallUpdate => {
            let snapshot = if let Some(handler) = inner.on_install_update.clone() {
                tokio::task::spawn_blocking(move || handler())
                    .await
                    .map_err(|_| rpc_error("internal_error", "update install task failed"))??
            } else {
                return Err(rpc_error(
                    "updater_disabled",
                    "Updates are not available in this build.",
                ));
            };
            encode(snapshot)
        }
        BridgeRequest::CommitUpdateInstall => {
            let snapshot = if let Some(handler) = inner.on_commit_update_install.clone() {
                tokio::task::spawn_blocking(move || handler())
                    .await
                    .map_err(|_| rpc_error("internal_error", "update commit task failed"))??
            } else {
                return Err(rpc_error(
                    "updater_disabled",
                    "Updates are not available in this build.",
                ));
            };
            encode(snapshot)
        }
        BridgeRequest::AbortUpdateInstall { reason } => {
            let snapshot = if let Some(handler) = inner.on_abort_update_install.clone() {
                tokio::task::spawn_blocking(move || handler(reason))
                    .await
                    .map_err(|_| rpc_error("internal_error", "update abort task failed"))??
            } else {
                return Err(rpc_error(
                    "updater_disabled",
                    "Updates are not available in this build.",
                ));
            };
            encode(snapshot)
        }
    }
}

fn default_disabled_update_state() -> UpdateStateSnapshot {
    let commit_sha = option_env!("POLYTOME_GIT_SHA")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    UpdateStateSnapshot {
        state_revision: 0,
        current_version: env!("CARGO_PKG_VERSION").to_string(),
        commit_sha,
        status: UpdateStatus::Disabled,
        disabled_reason: Some("development build".to_string()),
        target_version: None,
        progress_percent: None,
        downloaded_bytes: None,
        total_bytes: None,
        error: None,
    }
}

async fn client_mcp_control(
    client: &DaemonClient,
    server_name: &str,
    action: McpControlAction,
    callback_url: Option<&str>,
) -> Result<pt_bridge::McpControlResponse, RpcError> {
    client
        .mcp_control(server_name, action, callback_url)
        .await
        .map_err(client_error_to_rpc)
}

async fn first_live_session_key(inner: &Arc<Inner>) -> Option<String> {
    let fleet = inner.fleet.lock().await;
    fleet.order.iter().find_map(|key| {
        fleet
            .sessions
            .get(key)
            .filter(|runtime| runtime.summary.lifecycle == SessionLifecycleState::Live)
            .map(|_| key.clone())
    })
}

async fn build_bootstrap(inner: &Arc<Inner>) -> Result<BootstrapSnapshot, RpcError> {
    let (hosts, sessions, archived_recent) = {
        let fleet = inner.fleet.lock().await;
        (
            fleet.hosts.clone(),
            fleet.sessions_vec(),
            fleet.archived_recent.clone(),
        )
    };
    let client_store = inner.store.snapshot();
    let resolved_bin = pt_fleet::resolve_executable(&inner.polytoken_bin, "polytoken");
    let config_dir = inner.polytoken_config_dir.clone();
    let resolved_themes = tokio::task::spawn_blocking(move || {
        themes::load_themes(Some(&resolved_bin), config_dir.as_deref())
    })
    .await
    .map_err(|err| rpc_error("theme_load_failed", format!("theme loader failed: {err}")))?;
    let polytoken_binary_version = polytoken_binary_version(&inner.polytoken_bin).await;
    let client_epoch = inner
        .next_client_epoch
        .fetch_add(1, AtomicOrdering::AcqRel)
        + 1;
    Ok(BootstrapSnapshot {
        app_mode: inner.app_mode,
        polytoken_binary_version,
        backend_incarnation_id: inner.backend_incarnation_id.clone(),
        client_epoch,
        hosts,
        sessions,
        archived_recent,
        themes: resolved_themes.themes,
        configured_theme_id: resolved_themes.configured_theme_id,
        configured_theme_variant: resolved_themes.configured_theme_variant,
        config_watcher_status: Some(inner.auto_reload.watcher_status()),
        store_recovery_warnings: inner.store_recovery_warnings.clone(),
        slash_commands: pt_wire::builtin_slash_commands(),
        tui_actions: pt_wire::builtin_tui_actions(),
        tools: pt_wire::builtin_tools(),
        client_store,
    })
}

async fn polytoken_binary_version(bin: &Path) -> String {
    let fallback = || pt_wire::TARGET_POLYTOKEN_VERSION.to_string();
    let resolved = pt_fleet::resolve_executable(bin, "polytoken");
    let mut cmd = tokio::process::Command::new(resolved);
    pt_fleet::apply_augmented_path(&mut cmd);
    let result = tokio::time::timeout(Duration::from_secs(2), cmd.arg("--version").output()).await;
    let Ok(Ok(output)) = result else {
        return fallback();
    };
    if !output.status.success() {
        return fallback();
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let version = stdout.split_whitespace().last().unwrap_or("");
    if version.is_empty() {
        fallback()
    } else {
        version.to_string()
    }
}

fn validate_ssh_hosts(hosts: Vec<SshHostConfig>) -> Result<Vec<SshHostConfig>, RpcError> {
    let mut seen = HashSet::new();
    let mut validated = Vec::new();
    for host in hosts {
        let alias = host.alias.trim().to_string();
        if alias.is_empty() {
            return Err(rpc_error("invalid_argument", "ssh alias must not be empty"));
        }
        if alias.contains('\0') || alias.contains('\n') || alias.contains('\r') {
            return Err(rpc_error(
                "invalid_argument",
                "ssh alias contains control bytes",
            ));
        }
        if alias.starts_with('-') {
            return Err(rpc_error(
                "invalid_argument",
                "ssh alias must not start with '-'",
            ));
        }
        if !seen.insert(alias.clone()) {
            continue;
        }
        validated.push(SshHostConfig {
            alias,
            polytoken_bin: host.polytoken_bin,
            data_path: host.data_path,
        });
    }
    Ok(validated)
}

async fn report_client_context(client: &DaemonClient) -> Option<pt_wire::ClientContextResponse> {
    match tokio::time::timeout(Duration::from_secs(1), client.set_client_context()).await {
        Ok(Ok(ctx)) => Some(ctx),
        Ok(Err(err)) => {
            eprintln!("pt-core: failed to report client context: {err}");
            None
        }
        Err(_) => {
            eprintln!("pt-core: client context request timed out");
            None
        }
    }
}

async fn register_session(
    inner: &Arc<Inner>,
    runtime: SessionRuntime,
) -> Result<SessionSummary, RpcError> {
    let key = runtime.summary.session_key.clone();
    let (reconcile_actions, persist_result, summary) = {
        let mut fleet = inner.fleet.lock().await;
        fleet.stopping_sessions.remove(&key);
        fleet.purge_archived_recent_for_key(&key);
        inner.pty.unarchive_session(&key);
        let invalidated = fleet.upsert_session_checking_identity(key.clone(), runtime, false);
        let actions = invalidated
            .map(|inv| claim_reconcile_actions(inner, &fleet, vec![inv]))
            .unwrap_or_default();
        let persist_res = inner
            .membership
            .lock()
            .map_err(|_| anyhow::anyhow!("membership store lock poisoned"))
            .and_then(|mut m| m.admit_working(&key));
        (actions, persist_res, fleet.sessions[&key].summary.clone())
    };
    dispatch_reconcile_actions(inner, reconcile_actions);
    inner.emit_sessions_updated().await;
    if let Err(err) = persist_result {
        return Err(RpcError {
            code: "membership_persistence_failed".to_string(),
            message: format!("session registered, but failed to persist sidebar membership: {err}"),
            http_status: None,
            retryable: Some(true),
            raw: Some(json!({ "session_key": key })),
        });
    }
    Ok(summary)
}

async fn probe_runtime_presence(
    inner: &Arc<Inner>,
    runtime: &SessionRuntime,
) -> HostDaemonPresence {
    if let Some(alias) = &runtime.ssh_alias {
        let Ok(config) = ssh_config(inner, alias).await else {
            return HostDaemonPresence::Unknown {
                detail: format!("unknown SSH host configuration for {alias}"),
            };
        };
        let provider = SshHostProvider::new(config, inner.ssh_runner.clone());
        let known_pid = runtime.record.as_ref().and_then(|r| r.pid);
        provider
            .check_remote_daemon_presence(&runtime.summary.session_id, known_pid)
            .await
    } else {
        inspect_local_daemon_presence(
            runtime.session_dir.as_deref(),
            runtime.record.as_ref(),
        )
        .await
    }
}

/// Fast, network-free risk summary for a daemon that is still running.
/// Derive confirmation risk from cached session summary state.
///
/// Any active turn, pending interrogative, running job, active service, or previously
/// recorded unconfirmed/inaccessible risk requires confirmation; an idle running daemon
/// with no work at risk archives immediately without double-confirm.
const UNVERIFIED_DAEMON_RISK: &str = "inaccessible daemon (active work unverified)";

fn is_unverified_risk_item(item: &str) -> bool {
    let lower = item.to_ascii_lowercase();
    lower.contains("unverified")
        || lower.contains("inaccessible")
        || lower.contains("shutdown unconfirmed")
}

fn running_daemon_risk(summary: &SessionSummary) -> ArchiveRiskSummary {
    let activity = &summary.activity;
    let mut items = Vec::new();
    if activity.turn_in_flight {
        items.push("active turn".to_string());
    }
    if activity.waiting_interrogative.is_some() {
        items.push("pending interrogative".to_string());
    }
    let active_jobs = activity.active_job_count as usize;
    if active_jobs > 0 {
        items.push(format!(
            "{active_jobs} running job{}",
            plural(active_jobs)
        ));
    }
    let active_services = activity.active_service_count as usize;
    if active_services > 0 {
        items.push(format!(
            "{active_services} active service{}",
            plural(active_services)
        ));
    }
    if items.is_empty() {
        items.extend(
            summary
                .archive_risk
                .at_risk_items
                .iter()
                .filter(|item| item.as_str() != "running daemon")
                .cloned(),
        );
    } else {
        for item in &summary.archive_risk.at_risk_items {
            if is_unverified_risk_item(item) && !items.contains(item) {
                items.push(item.clone());
            }
        }
    }
    let requires_double_confirm = !items.is_empty();
    ArchiveRiskSummary {
        requires_double_confirm,
        at_risk_items: items,
    }
}

fn unverified_daemon_risk(summary: &SessionSummary) -> ArchiveRiskSummary {
    let mut fallback = running_daemon_risk(summary);
    fallback.requires_double_confirm = true;
    if !fallback
        .at_risk_items
        .iter()
        .any(|item| is_unverified_risk_item(item))
    {
        fallback
            .at_risk_items
            .push(UNVERIFIED_DAEMON_RISK.to_string());
    }
    fallback
}

/// Confirmation risk for a daemon that is still running.
///
/// A short live query surfaces any work at risk (active turn, pending interrogative,
/// running job, or active service). An idle reachable daemon with zero work at risk
/// archives immediately without double-confirm; if the daemon cannot be reached to verify
/// its state, require confirmation and surface both cached risk items and an uncertainty
/// marker so active work is never lost silently.
async fn archive_risk_now(inner: &Arc<Inner>, runtime: &SessionRuntime) -> ArchiveRiskSummary {
    let can_connect =
        runtime.record.as_ref().and_then(|record| record.port).is_some() && runtime.token.is_some();
    if can_connect {
        let live = async {
            let connection = connect_runtime(inner, runtime).await.ok()?;
            query_live_archive_risk(&connection.client).await.ok()
        };
        if let Ok(Some(risk)) = tokio::time::timeout(Duration::from_millis(400), live).await {
            return risk;
        }
    }
    unverified_daemon_risk(&runtime.summary)
}

/// Atomically commit `ArchiveDecision::ArchivedStopped` under the `fleet -> membership`
/// lock ordering so an interleaved `undo_archive_session` can never be overwritten by a
/// stale `record_archived`, and surface any membership persistence error via `stop_detail`.
async fn commit_archived_stopped(
    inner: &Arc<Inner>,
    session_key: &str,
    undo_token: &str,
    archived_sig: Option<String>,
    archived_at_ms: i64,
) -> Result<bool, String> {
    let mut fleet = inner.fleet.lock().await;
    fleet.clear_stopping_if_owned(session_key, undo_token);
    let Some(entry) = fleet
        .archived_recent
        .iter_mut()
        .find(|entry| entry.undo_token == undo_token)
    else {
        return Ok(false);
    };
    entry.stop_outcome = ArchiveStopOutcome::Stopped;
    let persist_res = inner
        .membership
        .lock()
        .map_err(|_| anyhow::anyhow!("membership store lock poisoned"))
        .and_then(|mut membership| {
            membership.record_archived(session_key, archived_sig, archived_at_ms)
        });
    match persist_res {
        Ok(()) => {
            entry.stop_detail = None;
            Ok(true)
        }
        Err(err) => {
            let detail = format!("failed to persist sidebar archive membership: {err}");
            entry.stop_detail = Some(detail.clone());
            Err(detail)
        }
    }
}

/// Stop an archived session's daemon without blocking the archive RPC.
///
/// The session leaves the working set immediately with `stop_outcome = "stopping"`;
/// background verification runs the shared terminate-and-verify state machine. A verified
/// stop persists archive membership, while a wedged or unconfirmable stop restores the
/// session with an actionable error so the operator can retry.
fn spawn_archive_terminate(
    inner: &Arc<Inner>,
    runtime: SessionRuntime,
    session_key: String,
    undo_token: String,
    archived_sig: Option<String>,
    archived_at_ms: i64,
) {
    let inner = inner.clone();
    tokio::spawn(async move {
        let (connection, connect_error) = match tokio::time::timeout(
            Duration::from_secs(3),
            connect_runtime(&inner, &runtime),
        )
        .await
        {
            Ok(Ok(connection)) => (Some(connection), None),
            Ok(Err(err)) => (None, Some(err.message)),
            Err(_) => (None, Some("daemon connect timed out".to_string())),
        };

        #[cfg(test)]
        {
            let hook = inner
                .test_archive_before_terminate
                .lock()
                .ok()
                .and_then(|slot| slot.clone());
            if let Some(hook) = hook {
                hook(&session_key).await;
            }
        }

        // Atomically revalidate archive ownership and claim termination under the fleet lock
        // right before executing the irreversible termination call. Once `termination_claimed`
        // is set, any subsequent `undo_archive_session` must await shutdown resolution instead
        // of restoring the session as `Live` mid-shutdown.
        let resolution_tx = {
            let mut fleet = inner.fleet.lock().await;
            let entry_present = fleet
                .archived_recent
                .iter()
                .any(|entry| entry.undo_token == undo_token);
            let live_same_daemon = fleet
                .sessions
                .get(&session_key)
                .is_some_and(|rt| daemon_signature(rt) == archived_sig);
            if entry_present && !live_same_daemon {
                if let Some(stopping) = fleet.stopping_sessions.get_mut(&session_key) {
                    if stopping.undo_token == undo_token && stopping.daemon_sig == archived_sig {
                        stopping.termination_claimed = true;
                        Some(stopping.resolution_tx.clone())
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            }
        };
        let Some(resolution_tx) = resolution_tx else {
            drop(connection);
            return;
        };
        let mut resolution_guard = TerminationResolutionGuard::new(resolution_tx);

        #[cfg(test)]
        {
            let hook = inner
                .test_archive_after_termination_claimed
                .lock()
                .ok()
                .and_then(|slot| slot.clone());
            if let Some(hook) = hook {
                hook(&session_key).await;
            }
        }

        let client_result = match &connection {
            Some(connection) => Ok(Some(connection.client.as_ref())),
            None => Err(connect_error.unwrap_or_else(|| "daemon connect failed".to_string())),
        };
        let probe_inner = inner.clone();
        let probe_runtime = runtime.clone();
        let decision = terminate_and_verify_daemon(
            client_result,
            true,
            Duration::from_secs(5),
            move || {
                let inner = probe_inner.clone();
                let runtime = probe_runtime.clone();
                async move { probe_runtime_presence(&inner, &runtime).await }
            },
        )
        .await;
        drop(connection);

        match decision {
            ArchiveDecision::ArchivedStopped => {
                let _ = commit_archived_stopped(
                    &inner,
                    &session_key,
                    &undo_token,
                    archived_sig,
                    archived_at_ms,
                )
                .await;
                resolution_guard.resolve();
                inner.emit_sessions_updated().await;
            }
            ArchiveDecision::StopNotConfirmed {
                outcome: _,
                detail,
            } => {
                let mut fleet = inner.fleet.lock().await;
                if let Some(stopping) = fleet.stopping_sessions.get(&session_key) {
                    if stopping.undo_token != undo_token {
                        return;
                    }
                }
                fleet.clear_stopping_if_owned(&session_key, &undo_token);
                let Some(position) = fleet
                    .archived_recent
                    .iter()
                    .position(|entry| entry.undo_token == undo_token)
                else {
                    // The archive was undone while shutdown verification was still running.
                    // Surface the failure on the restored session when it is the same daemon.
                    if let Some(existing) = fleet.sessions.get_mut(&session_key) {
                        if daemon_signature(existing) == archived_sig {
                            existing.summary.activity.discreet_error = Some(detail.clone());
                            existing.summary.archive_risk = ArchiveRiskSummary {
                                requires_double_confirm: true,
                                at_risk_items: vec![format!("shutdown unconfirmed ({detail})")],
                            };
                        }
                    }
                    drop(fleet);
                    resolution_guard.resolve();
                    inner.emit_sessions_updated().await;
                    return;
                };
                let entry = fleet.archived_recent.remove(position);
                let mut restored = fleet
                    .archived_runtimes
                    .remove(&undo_token)
                    .unwrap_or_else(|| runtime_from_archived(&entry));
                restored.summary.session_key = entry.session_key.clone();
                restored.summary.host_id = entry.host_id.clone();
                restored.summary.session_id = entry.session_id.clone();
                restored.summary.project_path = entry.project_path.clone();
                restored.summary.project_name = entry.project_name.clone();
                restored.summary.title = entry.title.clone();
                restored.summary.activity.discreet_error = Some(detail.clone());
                restored.summary.archive_risk = ArchiveRiskSummary {
                    requires_double_confirm: true,
                    at_risk_items: vec![format!("shutdown unconfirmed ({detail})")],
                };
                let key = restored.summary.session_key.clone();
                fleet.insert_session(key.clone(), restored);
                inner.pty.unarchive_session(&key);
                drop(fleet);
                resolution_guard.resolve();
                inner.emit_sessions_updated().await;
            }
            ArchiveDecision::RejectUnconfirmed { .. } => {
                let mut fleet = inner.fleet.lock().await;
                if fleet.stopping_sessions.contains_key(&session_key)
                    && !fleet.stopping_owned_by(&session_key, &undo_token)
                {
                    return;
                }
                fleet.clear_stopping_if_owned(&session_key, &undo_token);
                drop(fleet);
                resolution_guard.resolve();
                inner.emit_sessions_updated().await;
            }
        }
    });
}

async fn archive_session(
    inner: &Arc<Inner>,
    session_key: &str,
    confirmed_active_work: bool,
) -> Result<ArchiveSessionResponse, RpcError> {
    let _reap_block = acquire_reap_block(inner, session_key).await;
    let (runtime, captured_identity) = current_runtime_with_identity(inner, session_key).await?;
    let archived_sig = captured_identity.daemon_sig.clone();

    // Trust a live lifecycle without a probe; otherwise a bounded host check tells apart an
    // already stopped session (archive immediately) from a daemon we cannot see over HTTP.
    let presence = if runtime.summary.lifecycle == SessionLifecycleState::Live {
        HostDaemonPresence::Present {
            detail: "session is live".to_string(),
        }
    } else {
        match tokio::time::timeout(
            Duration::from_secs(2),
            probe_runtime_presence(inner, &runtime),
        )
        .await
        {
            Ok(presence) => presence,
            Err(_) => HostDaemonPresence::Unknown {
                detail: "host daemon presence probe timed out".to_string(),
            },
        }
    };

    #[cfg(test)]
    {
        let hook = inner
            .test_archive_after_presence_probe
            .lock()
            .ok()
            .and_then(|slot| slot.clone());
        if let Some(hook) = hook {
            hook(session_key).await;
        }
    }

    let daemon_present = presence != HostDaemonPresence::ConfirmedAbsent;

    if !confirmed_active_work && daemon_present {
        let risk = archive_risk_now(inner, &runtime).await;
        if risk.requires_double_confirm {
            let discreet_error = match &presence {
                HostDaemonPresence::Unknown { detail } => Some(detail.clone()),
                HostDaemonPresence::Present { .. } | HostDaemonPresence::ConfirmedAbsent => {
                    runtime.summary.activity.discreet_error.clone()
                }
            };
            let session = {
                let mut fleet = inner.fleet.lock().await;
                if fleet.session_identity(session_key).as_ref() != Some(&captured_identity) {
                    return Err(RpcError {
                        code: "session_changed".to_string(),
                        message: format!(
                            "session {session_key} changed while preparing archive; retry archive"
                        ),
                        http_status: None,
                        retryable: Some(true),
                        raw: Some(json!({ "session_key": session_key })),
                    });
                }
                if let Some(entry) = fleet.sessions.get_mut(session_key) {
                    entry.summary.archive_risk = risk.clone();
                    if let Some(err) = discreet_error {
                        entry.summary.activity.discreet_error = Some(err);
                    }
                    entry.summary.clone()
                } else {
                    let mut summary = runtime.summary.clone();
                    summary.archive_risk = risk.clone();
                    if let Some(err) = discreet_error {
                        summary.activity.discreet_error = Some(err);
                    }
                    summary
                }
            };
            inner.emit_sessions_updated().await;
            return Ok(ArchiveSessionResponse::ActiveWorkUnconfirmed {
                reason: ArchiveRejectReason::ActiveWorkUnconfirmed,
                archive_risk: risk,
                session,
            });
        }
    }

    let undo_token = uuid::Uuid::new_v4().to_string();
    let archived_at_ms = now_ms();
    let summary = runtime.summary.clone();
    let stop_outcome = if daemon_present {
        ArchiveStopOutcome::Stopping
    } else {
        ArchiveStopOutcome::Stopped
    };
    let archived = ArchivedSessionEntry {
        undo_token: undo_token.clone(),
        session_key: summary.session_key.clone(),
        host_id: summary.host_id.clone(),
        session_id: summary.session_id.clone(),
        project_path: summary.project_path.clone(),
        project_name: summary.project_name.clone(),
        title: summary.title.clone(),
        archived_at_ms,
        stop_outcome,
        stop_detail: None,
    };

    if !daemon_present {
        let (response, persist_result, archived_ptys) = {
            let mut fleet = inner.fleet.lock().await;
            if fleet.session_identity(session_key).as_ref() != Some(&captured_identity) {
                return Err(RpcError {
                    code: "session_changed".to_string(),
                    message: format!(
                        "session {session_key} changed while preparing archive; retry archive"
                    ),
                    http_status: None,
                    retryable: Some(true),
                    raw: Some(json!({ "session_key": session_key })),
                });
            }
            fleet.remove_session_and_archive(
                session_key,
                archived.clone(),
                undo_token,
                runtime.clone(),
                false,
            );
            let archived_ptys = inner.pty.fence_archive_session(session_key);
            let persist_res = inner
                .membership
                .lock()
                .map_err(|_| anyhow::anyhow!("membership store lock poisoned"))
                .and_then(|mut m| m.record_archived(session_key, archived_sig, archived_at_ms));
            (
                ArchiveSessionResponse::Accepted {
                    archived,
                    sessions: fleet.sessions_vec(),
                    archived_recent: fleet.archived_recent.clone(),
                },
                persist_res,
                archived_ptys,
            )
        };
        stop_subscription(inner, session_key);
        inner.retire_managed_local_daemon(session_key);
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
        let inner_task = Arc::clone(inner);
        let key_task = session_key.to_string();
        tokio::spawn(async move {
            #[cfg(test)]
            {
                let hook = inner_task
                    .test_archive_before_post_commit
                    .lock()
                    .ok()
                    .and_then(|slot| slot.clone());
                if let Some(hook) = hook {
                    hook(&key_task).await;
                }
            }
            let _ = tokio::task::spawn_blocking(move || archived_ptys.terminate()).await;
            let inner_search = Arc::clone(&inner_task);
            let key_search = key_task.clone();
            tokio::spawn(async move {
                invalidate_local_search_index(&inner_search, &key_search).await;
            });
            inner_task.emit_sessions_updated().await;
            let _ = done_tx.send(());
        });
        let _ = done_rx.await;
        if let Err(err) = persist_result {
            return Err(RpcError {
                code: "membership_persistence_failed".to_string(),
                message: format!(
                    "session archived, but failed to persist sidebar archive membership: {err}"
                ),
                http_status: None,
                retryable: Some(true),
                raw: Some(json!({
                    "stop_outcome": "stopped",
                    "session_key": session_key,
                })),
            });
        }
        return Ok(response);
    }

    let (response, archived_ptys) = {
        let mut fleet = inner.fleet.lock().await;
        if fleet.session_identity(session_key).as_ref() != Some(&captured_identity) {
            return Err(RpcError {
                code: "session_changed".to_string(),
                message: format!(
                    "session {session_key} changed while preparing archive; retry archive"
                ),
                http_status: None,
                retryable: Some(true),
                raw: Some(json!({ "session_key": session_key })),
            });
        }
        fleet.remove_session_and_archive(
            session_key,
            archived.clone(),
            undo_token.clone(),
            runtime.clone(),
            true,
        );
        let archived_ptys = inner.pty.fence_archive_session(session_key);
        (
            ArchiveSessionResponse::Accepted {
                archived,
                sessions: fleet.sessions_vec(),
                archived_recent: fleet.archived_recent.clone(),
            },
            archived_ptys,
        )
    };
    stop_subscription(inner, session_key);
    inner.retire_managed_local_daemon(session_key);
    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
    let inner_task = Arc::clone(inner);
    let key_task = session_key.to_string();
    tokio::spawn(async move {
        #[cfg(test)]
        {
            let hook = inner_task
                .test_archive_before_post_commit
                .lock()
                .ok()
                .and_then(|slot| slot.clone());
            if let Some(hook) = hook {
                hook(&key_task).await;
            }
        }
        let _ = tokio::task::spawn_blocking(move || archived_ptys.terminate()).await;
        let still_owned = {
            let fleet = inner_task.fleet.lock().await;
            fleet.stopping_owned_by(&key_task, &undo_token)
                && fleet
                    .archived_recent
                    .iter()
                    .any(|entry| entry.undo_token == undo_token)
        };
        if still_owned {
            spawn_archive_terminate(
                &inner_task,
                runtime,
                key_task.clone(),
                undo_token,
                archived_sig,
                archived_at_ms,
            );
        }
        let inner_search = Arc::clone(&inner_task);
        let key_search = key_task.clone();
        tokio::spawn(async move {
            invalidate_local_search_index(&inner_search, &key_search).await;
        });
        inner_task.emit_sessions_updated().await;
        let _ = done_tx.send(());
    });
    let _ = done_rx.await;
    Ok(response)
}

async fn undo_archive_session(
    inner: &Arc<Inner>,
    undo_token: &str,
) -> Result<UndoArchiveSessionResponse, RpcError> {
    let mut waited_for: Option<(String, Option<String>)> = None;
    let (response, persist_result, reconcile_actions) = loop {
        let wait_rx = {
            let mut fleet = inner.fleet.lock().await;
            let Some(position) = fleet
                .archived_recent
                .iter()
                .position(|entry| entry.undo_token == undo_token)
            else {
                // If shutdown verification failed (`StopNotConfirmed`) while undo was waiting,
                // `spawn_archive_terminate` already restored the session into `fleet.sessions`.
                // Skip subscription teardown so any fresh subscription acquired after
                // restoration is preserved along with its intent.
                if let Some((ref target_key, ref archived_sig)) = waited_for {
                    if let Some(existing) = fleet.sessions.get(target_key) {
                        if daemon_signature(existing) == *archived_sig {
                            break (
                                UndoArchiveSessionResponse {
                                    restored_session: existing.summary.clone(),
                                    sessions: fleet.sessions_vec(),
                                    archived_recent: fleet.archived_recent.clone(),
                                },
                                Ok(()),
                                Vec::new(),
                            );
                        }
                    }
                }
                return Err(rpc_error(
                    "unknown_archive_token",
                    format!("unknown archive token: {undo_token}"),
                ));
            };
            let target_key = fleet.archived_recent[position].session_key.clone();
            if let Some(stopping) = fleet.stopping_sessions.get(&target_key) {
                if stopping.undo_token == undo_token && stopping.termination_claimed {
                    let rx = stopping.resolution_tx.subscribe();
                    if !*rx.borrow() {
                        waited_for = Some((target_key.clone(), stopping.daemon_sig.clone()));
                        Some(rx)
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            }
            .map_or_else(
                || {
                    if fleet
                        .sessions
                        .get(&target_key)
                        .is_some_and(|rt| rt.summary.lifecycle == SessionLifecycleState::Live)
                    {
                        fleet.purge_archived_recent_for_key(&target_key);
                        return Err(rpc_error(
                            "unknown_archive_token",
                            format!("archive undo token invalidated by live relaunch: {undo_token}"),
                        ));
                    }
                    let entry = fleet.archived_recent.remove(position);
                    fleet.clear_stopping_if_owned(&target_key, undo_token);
                    let mut runtime = fleet
                        .archived_runtimes
                        .remove(undo_token)
                        .unwrap_or_else(|| runtime_from_archived(&entry));
                    runtime.summary.session_key = entry.session_key.clone();
                    runtime.summary.host_id = entry.host_id.clone();
                    runtime.summary.session_id = entry.session_id.clone();
                    runtime.summary.project_path = entry.project_path.clone();
                    runtime.summary.project_name = entry.project_name.clone();
                    runtime.summary.title = entry.title.clone();
                    match entry.stop_outcome {
                        ArchiveStopOutcome::Stopped => {
                            runtime.summary.lifecycle = SessionLifecycleState::Stopped;
                        }
                        ArchiveStopOutcome::Stopping => {
                            runtime.summary.lifecycle = SessionLifecycleState::Live;
                        }
                        _ => {}
                    }
                    runtime.summary.activity = empty_activity();
                    runtime.summary.warm_cache =
                        WarmCacheStatus::UnknownOrCold { pause_reason: None };
                    runtime.summary.archive_risk = empty_risk();
                    let restored = runtime.summary.clone();
                    let key = restored.session_key.clone();
                    fleet.insert_session(key.clone(), runtime);
                    // Atomically reconcile/invalidate any prior subscription under `fleet ->
                    // subscriptions` while holding the fleet lock for our own restoration.
                    let actions = fleet
                        .session_identity(&key)
                        .map(|identity| {
                            claim_reconcile_actions(inner, &fleet, vec![(key.clone(), identity)])
                        })
                        .unwrap_or_default();
                    inner.pty.unarchive_session(&key);
                    let persist_res = inner
                        .membership
                        .lock()
                        .map_err(|_| anyhow::anyhow!("membership store lock poisoned"))
                        .and_then(|mut m| m.admit_working(&key));
                    Ok(Err((
                        UndoArchiveSessionResponse {
                            restored_session: restored,
                            sessions: fleet.sessions_vec(),
                            archived_recent: fleet.archived_recent.clone(),
                        },
                        persist_res,
                        actions,
                    )))
                },
                |rx| Ok(Ok(rx)),
            )?
        };

        match wait_rx {
            Ok(mut rx) => {
                let _ = rx.wait_for(|&resolved| resolved).await;
                #[cfg(test)]
                {
                    let hook = inner
                        .test_undo_after_termination_wait
                        .lock()
                        .ok()
                        .and_then(|slot| slot.clone());
                    if let Some(hook) = hook {
                        if let Some((ref target_key, _)) = waited_for {
                            hook(target_key).await;
                        }
                    }
                }
            }
            Err(done) => break done,
        }
    };
    dispatch_reconcile_actions(inner, reconcile_actions);
    inner.emit_sessions_updated().await;
    if let Err(err) = persist_result {
        return Err(RpcError {
            code: "membership_persistence_failed".to_string(),
            message: format!("session restored in memory, but failed to persist sidebar membership: {err}"),
            http_status: None,
            retryable: Some(true),
            raw: Some(json!({
                "session_key": response.restored_session.session_key,
            })),
        });
    }
    Ok(response)
}

async fn list_historical_sessions(
    inner: &Arc<Inner>,
    host_id: Option<String>,
    query: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<HistoricalSessionEntry>, RpcError> {
    let mut entries = Vec::new();
    let include_local = host_id.as_deref().map(|id| id == "local").unwrap_or(true);
    if include_local {
        let local_entries = inner
            .local
            .list_historical_sessions(query.as_deref(), None)
            .await
            .map_err(fleet_error_to_rpc)?;
        entries.extend(local_entries);
    }
    let ssh_configs = inner.fleet.lock().await.ssh_hosts.clone();
    for config in ssh_configs {
        let host_key = format!("ssh:{}", config.alias);
        if let Some(filter) = &host_id {
            if filter != &host_key {
                continue;
            }
        }
        let provider = SshHostProvider::new(config, inner.ssh_runner.clone());
        let discovered = tokio::time::timeout(Duration::from_secs(5), provider.discover_sessions())
            .await
            .ok()
            .and_then(Result::ok);
        if let Some(sessions) = discovered {
            for session in sessions {
                let runtime = runtime_from_ssh(session);
                let summary = &runtime.summary;
                if let Some(query) = query.as_deref().map(str::trim).filter(|q| !q.is_empty()) {
                    if !matches_query(
                        query,
                        &[
                            &summary.title,
                            &summary.project_path,
                            &summary.project_name,
                            &summary.session_id,
                        ],
                    ) {
                        continue;
                    }
                }
                entries.push(HistoricalSessionEntry {
                    host_id: summary.host_id.clone(),
                    session_id: summary.session_id.clone(),
                    project_path: summary.project_path.clone(),
                    project_name: summary.project_name.clone(),
                    title: summary.title.clone(),
                    starred: summary.starred,
                    last_active_at: summary.started_at.clone(),
                    is_live: summary.lifecycle == SessionLifecycleState::Live,
                });
            }
        }
    }
    entries.sort_by(|left, right| {
        right
            .last_active_at
            .cmp(&left.last_active_at)
            .then_with(|| left.title.cmp(&right.title))
            .then_with(|| left.session_id.cmp(&right.session_id))
    });
    if let Some(limit) = limit {
        entries.truncate(limit as usize);
    }
    Ok(entries)
}

async fn open_artifact_ticket(
    inner: &Arc<Inner>,
    session_key: String,
    target: ArtifactTicketTarget,
    enable_pointing_overlay: Option<bool>,
    inline_embed: Option<bool>,
) -> Result<ArtifactSandboxTicket, RpcError> {
    let runtime = current_runtime(inner, &session_key).await?;
    let overlay = enable_pointing_overlay.unwrap_or(false);
    let is_inline_embed = inline_embed.unwrap_or(false);
    let frame_nonce = uuid::Uuid::new_v4().to_string();
    let ticket = uuid::Uuid::new_v4().to_string();
    let port = inner.sandbox.port();
    match target {
        ArtifactTicketTarget::File { path } => {
            let (
                content_kind,
                layout,
                raw_text,
                payload,
                resolved_path,
                project_rel_path,
                is_scratch,
            ) = if runtime.ssh_alias.is_some() {
                let remote = read_remote_artifact(inner, &runtime, &path).await?;
                let (content_kind, layout, raw_text) =
                    sandbox::classify_file(Path::new(&remote.normalized_path), &remote.bytes);
                (
                    content_kind,
                    layout,
                    raw_text,
                    FilePayload::InMemory {
                        bytes: remote.bytes,
                    },
                    remote.resolved_path,
                    remote.project_rel_path,
                    remote.is_scratch,
                )
            } else {
                let resolved = resolve_local_artifact(
                    &runtime,
                    &inner.state_dir,
                    &inner.polytoken_data_dir,
                    &path,
                )?;
                let (content_kind, layout, raw_text) =
                    sandbox::classify_file(&resolved.path, &resolved.bytes);
                let resolved_path = Some(resolved.path.to_string_lossy().into_owned());
                let project_rel_path = resolved.project_rel_path;
                let is_scratch = resolved.is_scratch;
                let payload = FilePayload::Local(LocalFilePolicy {
                    path: resolved.path,
                    main_roots: resolved.main_roots,
                    subasset_roots: resolved.subasset_roots,
                    deny_prefixes: resolved.deny_prefixes,
                    scratch_root: resolved.scratch_root,
                });
                (
                    content_kind,
                    layout,
                    raw_text,
                    payload,
                    resolved_path,
                    project_rel_path,
                    is_scratch,
                )
            };
            inner.sandbox.insert(
                ticket.clone(),
                TicketState {
                    frame_nonce: frame_nonce.clone(),
                    enable_pointing_overlay: overlay,
                    inline_embed: is_inline_embed,
                    target: TicketTarget::File { payload, layout },
                },
            );
            let sandbox_url = format!("http://127.0.0.1:{port}/sandbox/{ticket}/index.html");
            Ok(ArtifactSandboxTicket {
                sandbox_url,
                frame_nonce,
                content_kind,
                raw_text,
                resolved_path,
                project_rel_path,
                is_scratch,
            })
        }
        ArtifactTicketTarget::PluginSurface {
            plugin,
            surface_id: _,
            http_path,
        } => {
            if plugin.trim().is_empty() {
                return Err(rpc_error(
                    "invalid_argument",
                    "plugin name must not be empty",
                ));
            }
            let url_path = normalize_surface_http_path(&http_path)?;
            let content_kind = SandboxContentKind::PluginSurface;
            inner.sandbox.insert(
                ticket.clone(),
                TicketState {
                    frame_nonce: frame_nonce.clone(),
                    enable_pointing_overlay: overlay,
                    inline_embed: is_inline_embed,
                    target: TicketTarget::PluginSurface {
                        session_key,
                        plugin,
                    },
                },
            );
            let sandbox_url = format!("http://127.0.0.1:{port}/sandbox/{ticket}/{url_path}");
            Ok(ArtifactSandboxTicket {
                sandbox_url,
                frame_nonce,
                content_kind,
                raw_text: None,
                resolved_path: None,
                project_rel_path: None,
                is_scratch: false,
            })
        }
    }
}

fn runtime_declared_cwds(runtime: &SessionRuntime) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let Some(session_dir) = &runtime.session_dir else {
        return paths;
    };
    let Ok(raw) = std::fs::read_to_string(session_dir.join("session.json")) else {
        return paths;
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return paths;
    };
    for key in ["cwd", "project_cwd"] {
        if let Some(path) = value
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|path| !path.is_empty())
        {
            paths.push(PathBuf::from(path));
        }
    }
    paths
}

struct ResolvedLocalArtifact {
    path: PathBuf,
    project_rel_path: Option<String>,
    is_scratch: bool,
    main_roots: Vec<PathBuf>,
    subasset_roots: Vec<PathBuf>,
    deny_prefixes: Vec<PathBuf>,
    scratch_root: Option<PathBuf>,
    bytes: Vec<u8>,
}

fn normalize_artifact_path(raw: &str) -> Result<String, RpcError> {
    let raw = raw.trim();
    let trimmed = if let Some(uri) = raw
        .get(..7)
        .filter(|prefix| prefix.eq_ignore_ascii_case("file://"))
        .map(|_| &raw[7..])
    {
        let path = if let Some(after_localhost) = uri
            .get(..10)
            .filter(|prefix| prefix.eq_ignore_ascii_case("localhost/"))
            .map(|_| &uri[10..])
        {
            after_localhost
        } else if let Some(after_slash) = uri.strip_prefix('/') {
            after_slash
        } else {
            return Err(artifact_error(
                "invalid_artifact_path",
                "expected a local file URI",
            ));
        };
        let path = path.split(['?', '#']).next().unwrap_or_default();
        format!("/{}", sandbox::percent_decode(&path.replace('+', "%2B")))
    } else {
        raw.to_string()
    };
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(artifact_error(
            "invalid_artifact_path",
            "artifact path is empty or invalid",
        ));
    }
    Ok(trimmed)
}

fn resolve_local_artifact(
    runtime: &SessionRuntime,
    state_dir: &Path,
    data_dir: &Path,
    raw: &str,
) -> Result<ResolvedLocalArtifact, RpcError> {
    let trimmed = normalize_artifact_path(raw)?;
    let raw_path = Path::new(&trimmed);
    for component in raw_path.components() {
        if matches!(component, Component::ParentDir) {
            return Err(artifact_error(
                "artifact_access_denied",
                "path traversal is not allowed",
            ));
        }
    }
    // Only the literal scratch directory of this session may bypass the
    // sessions-v1 deny rule. Never promote a symlink target to a trusted root.
    let sessions_v1 = data_dir.join("sessions-v1");
    let scratch_root = runtime.session_dir.as_ref().and_then(|dir| {
        let expected = sessions_v1
            .canonicalize()
            .ok()?
            .join(&runtime.summary.session_id)
            .join("scratch");
        let actual = dir.join("scratch").canonicalize().ok()?;
        (actual == expected && actual.is_dir()).then_some(actual)
    });
    let canonical_project_root = (!runtime.summary.project_path.trim().is_empty())
        .then(|| PathBuf::from(&runtime.summary.project_path))
        .and_then(|root| std::fs::canonicalize(root).ok());
    let mut root_paths = Vec::new();
    if !runtime.summary.project_path.trim().is_empty() {
        root_paths.push(PathBuf::from(&runtime.summary.project_path));
    }
    for cwd in runtime_declared_cwds(runtime) {
        if !root_paths.contains(&cwd) {
            root_paths.push(cwd);
        }
    }
    let mut main_roots = Vec::new();
    for root_path in &root_paths {
        let Ok(canonical) = std::fs::canonicalize(root_path) else {
            continue;
        };
        if !main_roots.contains(&canonical) {
            main_roots.push(canonical);
        }
    }
    if let Some(scratch) = &scratch_root {
        main_roots.push(scratch.clone());
        root_paths.insert(0, scratch.clone());
    }
    let deny_prefixes = vec![
        std::fs::canonicalize(state_dir).unwrap_or_else(|_| absolute_path(state_dir)),
        std::fs::canonicalize(&sessions_v1).unwrap_or_else(|_| absolute_path(&sessions_v1)),
    ];
    let candidates: Vec<PathBuf> = if raw_path.is_absolute() {
        vec![raw_path.to_path_buf()]
    } else {
        let mut paths = Vec::new();
        if let (Some(scratch), Ok(relative)) = (&scratch_root, raw_path.strip_prefix("scratch")) {
            if !relative.as_os_str().is_empty() {
                paths.push(scratch.join(relative));
            }
        }
        paths.extend(root_paths.iter().map(|root| root.join(raw_path)));
        paths
    };
    let mut last_error: Option<String> = None;
    for candidate in candidates {
        let canonical = match std::fs::canonicalize(&candidate) {
            Ok(path) => path,
            Err(error) => {
                last_error = Some(error.to_string());
                continue;
            }
        };
        if !canonical.is_file() {
            last_error = Some("artifact is not a regular file".to_string());
            continue;
        }
        if sandbox::check_allowed(
            &canonical,
            &main_roots,
            &deny_prefixes,
            scratch_root.as_deref(),
        )
        .is_err()
        {
            return Err(artifact_error(
                "artifact_access_denied",
                "artifact path is outside allowed roots",
            ));
        }
        let bytes = pt_fleet::host_fs::read_bounded(&canonical, sandbox::MAX_ARTIFACT_BYTES)
            .map_err(|error| artifact_error("artifact_read_failed", error.to_string()))?;
        let is_scratch = scratch_root
            .as_ref()
            .is_some_and(|root| canonical.starts_with(root));
        let project_rel_path = if is_scratch {
            None
        } else {
            canonical_project_root
                .as_ref()
                .and_then(|root| canonical.strip_prefix(root).ok())
                .map(|rel| {
                    rel.components()
                        .map(|c| c.as_os_str().to_string_lossy().into_owned())
                        .collect::<Vec<_>>()
                        .join("/")
                })
                .filter(|rel| !rel.is_empty())
        };
        let subasset_root = canonical
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| canonical.clone());
        return Ok(ResolvedLocalArtifact {
            path: canonical,
            project_rel_path,
            is_scratch,
            main_roots,
            subasset_roots: vec![subasset_root],
            deny_prefixes,
            scratch_root,
            bytes,
        });
    }
    Err(artifact_error(
        "artifact_not_found",
        last_error.unwrap_or_else(|| "artifact file not found".to_string()),
    ))
}

fn shell_path_expr(path: &str) -> String {
    if path == "~" {
        "\"$HOME\"".to_string()
    } else if let Some(rest) = path.strip_prefix("~/") {
        format!("\"$HOME\"/{}", shell_quote(rest))
    } else {
        shell_quote(path)
    }
}

fn build_remote_artifact_command(
    sessions_root: &str,
    session_id: &str,
    remote_project: &str,
    candidates: &[String],
) -> String {
    let mut script = String::from(
        "resolve_dir() { (cd -P -- \"$1\" 2>/dev/null && pwd -P); }; \
         resolve_file() { \
           if command -v realpath >/dev/null 2>&1; then realpath -- \"$1\" 2>/dev/null && return 0; fi; \
           if command -v readlink >/dev/null 2>&1; then readlink -f -- \"$1\" 2>/dev/null && return 0; fi; \
           if command -v python3 >/dev/null 2>&1; then python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' \"$1\" 2>/dev/null && return 0; fi; \
           return 1; \
         }; ",
    );
    script.push_str(&format!(
        "sessions_root=$(resolve_dir {}); ",
        shell_path_expr(sessions_root)
    ));
    script.push_str(&format!(
        "scratch_root=''; \
         if [ -n \"$sessions_root\" ]; then \
           expected_scratch=\"$sessions_root\"/{}/scratch; \
           actual_scratch=$(resolve_dir \"$expected_scratch\"); \
           if [ -n \"$actual_scratch\" ] && [ \"$actual_scratch\" = \"$expected_scratch\" ] && [ -d \"$actual_scratch\" ]; then \
             scratch_root=\"$actual_scratch\"; \
           fi; \
         fi; ",
        shell_quote(session_id)
    ));
    if remote_project.is_empty() {
        script.push_str("project_root=''; ");
    } else {
        script.push_str(&format!(
            "project_root=$(resolve_dir {}); ",
            shell_path_expr(remote_project)
        ));
    }
    script.push_str(
        "try_candidate() { \
           cand=\"$1\"; \
           [ -e \"$cand\" ] || [ -L \"$cand\" ] || return 2; \
           canon=$(resolve_file \"$cand\") || return 3; \
           [ -f \"$canon\" ] || return 2; \
           lower=$(printf '%s\\n' \"$canon\" | tr '[:upper:]' '[:lower:]'); \
           case \"$lower\" in */credential.json|*/credential.json/*) return 3 ;; esac; \
           in_scratch=0; in_project=0; \
           if [ -n \"$scratch_root\" ]; then case \"$canon\" in \"$scratch_root\"/*) in_scratch=1 ;; esac; fi; \
           if [ -n \"$project_root\" ]; then case \"$canon\" in \"$project_root\"/*) in_project=1 ;; esac; fi; \
           if [ \"$in_scratch\" -eq 0 ] && [ \"$in_project\" -eq 0 ]; then return 3; fi; \
           if [ \"$in_scratch\" -eq 0 ] && [ -n \"$sessions_root\" ]; then \
             case \"$canon\" in \"$sessions_root\"|\"$sessions_root\"/*) return 3 ;; esac; \
           fi; \
           printf '__PT_ARTIFACT_META__\\t%s\\t%s\\t%s\\n' \"$in_scratch\" \"$project_root\" \"$canon\" && cat -- \"$canon\" && exit 0; \
           return 4; \
         }; \
         denied=0; ",
    );
    for candidate in candidates {
        script.push_str(&format!(
            "try_candidate {}; rc=$?; if [ \"$rc\" -eq 3 ]; then exit 3; fi; ",
            shell_path_expr(candidate)
        ));
    }
    script.push_str("exit 2");
    script
}

struct ResolvedRemoteArtifact {
    normalized_path: String,
    resolved_path: Option<String>,
    project_rel_path: Option<String>,
    is_scratch: bool,
    bytes: Vec<u8>,
}

fn parse_remote_artifact_output(stdout: &str, normalized_path: String) -> ResolvedRemoteArtifact {
    if let Some((header, body)) = stdout.split_once('\n') {
        if let Some(meta) = header.strip_prefix("__PT_ARTIFACT_META__\t") {
            let mut parts = meta.splitn(3, '\t');
            let in_scratch = parts.next().unwrap_or("0") == "1";
            let project_root = parts.next().unwrap_or("");
            let canon = parts.next().unwrap_or("");
            let resolved_path = (!canon.is_empty()).then(|| canon.to_string());
            let project_rel_path = if in_scratch || project_root.is_empty() {
                None
            } else {
                canon
                    .strip_prefix(&format!("{}/", project_root.trim_end_matches('/')))
                    .filter(|rel| !rel.is_empty())
                    .map(str::to_string)
            };
            return ResolvedRemoteArtifact {
                normalized_path: resolved_path.clone().unwrap_or(normalized_path),
                resolved_path,
                project_rel_path,
                is_scratch: in_scratch,
                bytes: body.as_bytes().to_vec(),
            };
        }
    }
    ResolvedRemoteArtifact {
        normalized_path,
        resolved_path: None,
        project_rel_path: None,
        is_scratch: false,
        bytes: stdout.as_bytes().to_vec(),
    }
}

async fn read_remote_artifact(
    inner: &Arc<Inner>,
    runtime: &SessionRuntime,
    raw: &str,
) -> Result<ResolvedRemoteArtifact, RpcError> {
    let alias = runtime
        .ssh_alias
        .as_ref()
        .ok_or_else(|| rpc_error("invalid_host", "session is not remote"))?;
    let trimmed = normalize_artifact_path(raw)?;
    let raw_path = Path::new(&trimmed);
    for component in raw_path.components() {
        if matches!(component, Component::ParentDir) {
            return Err(artifact_error(
                "artifact_access_denied",
                "path traversal is not allowed",
            ));
        }
        if let Component::Normal(name) = component {
            if name
                .to_string_lossy()
                .eq_ignore_ascii_case("credential.json")
            {
                return Err(artifact_error(
                    "artifact_access_denied",
                    "credential files are not accessible",
                ));
            }
        }
    }
    let config = ssh_config(inner, alias).await?;
    let data_path = config
        .data_path
        .unwrap_or_else(|| "~/.local/share/polytoken".to_string());
    let data_root = data_path.trim_end_matches('/').to_string();
    let sessions_root = format!("{data_root}/sessions-v1");
    let remote_scratch = format!("{sessions_root}/{}/scratch", runtime.summary.session_id);
    let remote_project = runtime
        .summary
        .project_path
        .trim_end_matches('/')
        .to_string();
    let candidates: Vec<String> =
        if trimmed.starts_with('/') || trimmed == "~" || trimmed.starts_with("~/") {
            vec![trimmed.clone()]
        } else {
            let mut candidates = Vec::new();
            if let Ok(relative) = raw_path.strip_prefix("scratch") {
                if !relative.as_os_str().is_empty() {
                    candidates.push(format!(
                        "{remote_scratch}/{}",
                        relative.to_string_lossy()
                    ));
                }
            }
            if !remote_scratch.is_empty() {
                candidates.push(format!("{remote_scratch}/{trimmed}"));
            }
            if !remote_project.is_empty() {
                candidates.push(format!("{remote_project}/{trimmed}"));
            }
            candidates
        };
    let command = build_remote_artifact_command(
        &sessions_root,
        &runtime.summary.session_id,
        &remote_project,
        &candidates,
    );
    let output = inner
        .ssh_runner
        .run_command(alias, &command)
        .await
        .map_err(fleet_error_to_rpc)?;
    match output.status {
        Some(0) => Ok(parse_remote_artifact_output(&output.stdout, trimmed)),
        Some(3) => Err(artifact_error(
            "artifact_access_denied",
            "artifact path is outside allowed roots",
        )),
        _ => Err(artifact_error(
            "artifact_not_found",
            "remote artifact file not found",
        )),
    }
}

fn normalize_surface_http_path(raw: &str) -> Result<String, RpcError> {
    let trimmed = raw.trim();
    let base = if trimmed.is_empty() {
        "index.html"
    } else {
        trimmed
    };
    let base = base.trim_start_matches('/');
    let (path_part, query_part) = match base.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (base, None),
    };
    let path_part = if path_part.is_empty() {
        "index.html"
    } else {
        path_part
    };
    if path_part.contains('\0') {
        return Err(rpc_error("invalid_argument", "invalid plugin surface path"));
    }
    for component in Path::new(path_part).components() {
        match component {
            Component::Normal(name) => {
                if name.to_string_lossy().is_empty() {
                    return Err(rpc_error("invalid_argument", "invalid plugin surface path"));
                }
            }
            Component::CurDir => {}
            _ => {
                return Err(rpc_error(
                    "invalid_argument",
                    "plugin surface path must not traverse directories",
                ));
            }
        }
    }
    let encoded = encode_url_path(path_part);
    let full = match query_part {
        Some(query) => format!("{encoded}?{query}"),
        None => encoded,
    };
    Ok(full)
}

fn encode_url_path(path: &str) -> String {
    path.split('/')
        .map(percent_encode_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn percent_encode_segment(segment: &str) -> String {
    let mut out = String::new();
    for byte in segment.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

fn shell_quote(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            quoted.push_str("'\\''");
        } else {
            quoted.push(ch);
        }
    }
    quoted.push('\'');
    quoted
}

fn absolute_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    }
}

fn is_subsequence(needle: &str, haystack: &str) -> bool {
    let mut haystack_chars = haystack.chars();
    needle
        .chars()
        .all(|needle_char| haystack_chars.any(|hay_char| hay_char == needle_char))
}

fn matches_query(query: &str, fields: &[&str]) -> bool {
    let needle = query.to_ascii_lowercase();
    let haystack = fields
        .iter()
        .map(|field| field.to_ascii_lowercase())
        .collect::<Vec<_>>()
        .join(" ");
    haystack.contains(&needle) || is_subsequence(&needle, &haystack)
}

fn is_scratch_project(project_path: &str, project_name: &str) -> bool {
    let clean = project_path.trim().trim_end_matches('/');
    if clean.is_empty() {
        return true;
    }
    let lower_path = clean.to_ascii_lowercase();
    let lower_name = project_name.trim().to_ascii_lowercase();
    lower_path.ends_with("/.gemini/antigravity/scratch")
        || lower_path.ends_with("/antigravity/scratch")
        || (lower_name == "scratch"
            && (lower_path.contains("/.gemini/")
                || lower_path.starts_with("/tmp/")
                || lower_path.starts_with("/private/tmp/")))
}

fn clean_remote_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed == "/" {
        return "/".to_string();
    }
    let mut out = String::with_capacity(trimmed.len());
    let mut prev_slash = false;
    for ch in trimmed.chars() {
        if ch == '/' {
            if !prev_slash {
                out.push('/');
            }
            prev_slash = true;
        } else {
            out.push(ch);
            prev_slash = false;
        }
    }
    while out.len() > 1 && out.ends_with('/') {
        out.pop();
    }
    out
}

fn canonicalize_project_for_host(host_id: &str, raw_path: &str) -> (String, String, String) {
    if host_id == "local" {
        let expanded = expand_tilde_local(raw_path.trim());
        let canon = std::fs::canonicalize(&expanded).unwrap_or_else(|_| {
            let mut normalized = PathBuf::new();
            for comp in expanded.components() {
                match comp {
                    Component::CurDir => {}
                    Component::ParentDir => {
                        normalized.pop();
                    }
                    other => normalized.push(other.as_os_str()),
                }
            }
            if normalized.as_os_str().is_empty() {
                expanded
            } else {
                normalized
            }
        });
        let path_str = canon.to_string_lossy().to_string();
        let name = canon
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .unwrap_or(&path_str)
            .to_string();
        let key = format!("local\0{path_str}");
        (key, path_str, name)
    } else {
        let cleaned = clean_remote_path(raw_path);
        let name = cleaned
            .rsplit('/')
            .find(|seg| !seg.is_empty())
            .unwrap_or(&cleaned)
            .to_string();
        let key = format!("{host_id}\0{cleaned}");
        (key, cleaned, name)
    }
}

fn remote_label_for_host(host_id: &str) -> Option<String> {
    host_id.strip_prefix("ssh:").map(str::to_string)
}

async fn list_projects(inner: &Arc<Inner>) -> Result<ListProjectsResponse, RpcError> {
    let (roots, recent_projects) = {
        let prefs = inner.store.snapshot().preferences;
        (prefs.project_roots, prefs.recent_projects)
    };

    let (active_sessions, archived_recent) = {
        let fleet = inner.fleet.lock().await;
        let active: Vec<SessionSummary> = fleet
            .order
            .iter()
            .filter_map(|k| fleet.sessions.get(k).map(|rt| rt.summary.clone()))
            .collect();
        (active, fleet.archived_recent.clone())
    };

    let local_history = inner
        .local
        .list_historical_sessions(None, Some(60))
        .await
        .unwrap_or_default();

    let mut by_key: HashMap<String, ProjectCandidateEntry> = HashMap::new();
    let mut upsert = |host_id: &str,
                      remote_label: Option<String>,
                      raw_path: &str,
                      fallback_name: &str,
                      source: &str,
                      ts_ms: i64| {
        if raw_path.trim().is_empty() {
            return;
        }
        let (dedup_key, canon_path, derived_name) = canonicalize_project_for_host(host_id, raw_path);
        let name = if derived_name.is_empty() && !fallback_name.trim().is_empty() {
            fallback_name.trim().to_string()
        } else {
            derived_name
        };
        if is_scratch_project(&canon_path, &name) {
            return;
        }
        let label = remote_label.or_else(|| remote_label_for_host(host_id));
        match by_key.get_mut(&dedup_key) {
            Some(existing) => {
                if ts_ms > existing.last_used_at_ms {
                    existing.last_used_at_ms = ts_ms;
                }
                let promote_source = (existing.source == "discovered" && source != "discovered")
                    || (existing.source == "archived"
                        && (source == "active" || source == "recent"));
                if promote_source {
                    existing.source = source.to_string();
                }
            }
            None => {
                by_key.insert(
                    dedup_key,
                    ProjectCandidateEntry {
                        host_id: host_id.to_string(),
                        remote_host_label: label,
                        project_path: canon_path,
                        project_name: name,
                        source: source.to_string(),
                        last_used_at_ms: ts_ms,
                    },
                );
            }
        }
    };

    for (idx, r) in recent_projects.iter().enumerate() {
        let fallback_ts = if r.last_used_at_ms > 0 {
            r.last_used_at_ms
        } else {
            1_000_000 - (idx as i64)
        };
        upsert(
            &r.host_id,
            None,
            &r.project_path,
            &r.project_name,
            "recent",
            fallback_ts,
        );
    }

    for (idx, s) in active_sessions.iter().enumerate() {
        let parsed_ts = s
            .started_at
            .as_deref()
            .and_then(pt_client::parse_rfc3339_ms)
            .unwrap_or_else(|| now_ms() - (idx as i64));
        upsert(
            &s.host_id,
            s.remote_host_label.clone(),
            &s.project_path,
            &s.project_name,
            "active",
            parsed_ts,
        );
    }

    for entry in &archived_recent {
        upsert(
            &entry.host_id,
            None,
            &entry.project_path,
            &entry.project_name,
            "archived",
            entry.archived_at_ms.max(1),
        );
    }

    for (idx, h) in local_history.iter().enumerate() {
        let parsed_ts = h
            .last_active_at
            .as_deref()
            .and_then(pt_client::parse_rfc3339_ms)
            .unwrap_or_else(|| 500_000 - (idx as i64));
        upsert(
            &h.host_id,
            None,
            &h.project_path,
            &h.project_name,
            "archived",
            parsed_ts.max(1),
        );
    }

    for root in &roots {
        let root_dir = expand_tilde_local(root.trim());
        let Ok(entries) = std::fs::read_dir(&root_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(name_str) = file_name.to_str() else {
                continue;
            };
            if name_str.starts_with('.') {
                continue;
            }
            let path = entry.path();
            if path.is_dir() {
                let raw = path.to_string_lossy();
                upsert("local", None, &raw, name_str, "discovered", 0);
            }
        }
    }

    let mut projects: Vec<ProjectCandidateEntry> = by_key.into_values().collect();
    projects.sort_by(|a, b| {
        let a_recent = a.last_used_at_ms > 0;
        let b_recent = b.last_used_at_ms > 0;
        b_recent
            .cmp(&a_recent)
            .then_with(|| b.last_used_at_ms.cmp(&a.last_used_at_ms))
            .then_with(|| {
                a.project_name
                    .to_ascii_lowercase()
                    .cmp(&b.project_name.to_ascii_lowercase())
            })
            .then_with(|| a.host_id.cmp(&b.host_id))
            .then_with(|| a.project_path.cmp(&b.project_path))
    });

    Ok(ListProjectsResponse { projects, roots })
}

async fn pick_project_folder(inner: &Arc<Inner>) -> Result<Option<String>, RpcError> {
    let custom = inner
        .folder_picker_override
        .lock()
        .ok()
        .and_then(|g| g.clone());
    if let Some(script) = custom {
        let out = tokio::process::Command::new(script)
            .output()
            .await
            .map_err(|e| rpc_error("picker_failed", format!("folder picker failed: {e}")))?;
        if !out.status.success() {
            return Ok(None);
        }
        let chosen = String::from_utf8_lossy(&out.stdout)
            .trim()
            .trim_end_matches('/')
            .to_string();
        return Ok(if chosen.is_empty() { None } else { Some(chosen) });
    }
    #[cfg(target_os = "macos")]
    {
        let out = tokio::process::Command::new("/usr/bin/osascript")
            .arg("-e")
            .arg("POSIX path of (choose folder with prompt \"Select Project Folder\")")
            .output()
            .await
            .map_err(|e| rpc_error("picker_failed", format!("osascript failed: {e}")))?;
        if !out.status.success() {
            return Ok(None);
        }
        let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if raw.is_empty() {
            return Ok(None);
        }
        let trimmed = if raw.len() > 1 {
            raw.trim_end_matches('/').to_string()
        } else {
            raw
        };
        Ok(Some(trimmed))
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(None)
    }
}

async fn search_project_files(
    inner: &Arc<Inner>,
    host_id: &str,
    project_path: &str,
    query: &str,
    include_ignored: Option<bool>,
    limit: Option<u32>,
) -> Result<SearchSessionFilesResponse, RpcError> {
    let max_results = limit.unwrap_or(8).clamp(1, 50) as usize;
    let (_, canon_path, _) = canonicalize_project_for_host(host_id, project_path);

    // If a live session already exists for this host + project, reuse its daemon search.
    let existing_live_key = {
        let fleet = inner.fleet.lock().await;
        fleet.sessions.values().find_map(|rt| {
            let (_, rt_canon, _) =
                canonicalize_project_for_host(&rt.summary.host_id, &rt.summary.project_path);
            if rt.summary.lifecycle == SessionLifecycleState::Live
                && rt.summary.host_id == host_id
                && rt_canon == canon_path
            {
                Some(rt.summary.session_key.clone())
            } else {
                None
            }
        })
    };
    if let Some(session_key) = existing_live_key {
        if let Ok(conn) = connect_session(inner, &session_key).await {
            if let Ok(resp) = conn
                .client
                .search_files(query, None, include_ignored, limit)
                .await
            {
                return Ok(resp);
            }
        }
    }

    if host_id != "local" {
        return Ok(SearchSessionFilesResponse {
            entries: Vec::new(),
        });
    }

    let root = PathBuf::from(&canon_path);
    let query_owned = query.to_string();
    let include_ignored = include_ignored.unwrap_or(false);
    let entries = tokio::task::spawn_blocking(move || {
        walk_local_project_files(&root, &query_owned, include_ignored, max_results)
    })
    .await
    .map_err(|err| rpc_error("internal_error", format!("file search task failed: {err}")))?;

    Ok(SearchSessionFilesResponse { entries })
}

fn has_vcs_component(rel: &Path) -> bool {
    rel.components().any(|component| {
        matches!(
            component,
            std::path::Component::Normal(name)
                if name == std::ffi::OsStr::new(".git") || name == std::ffi::OsStr::new(".jj")
        )
    })
}

fn walk_local_project_files(
    root: &Path,
    query: &str,
    include_ignored: bool,
    max_results: usize,
) -> Vec<SessionSearchEntry> {
    let Ok(canon_root) = std::fs::canonicalize(root) else {
        return Vec::new();
    };
    if !canon_root.is_dir() {
        return Vec::new();
    }

    let needle = query.trim().to_ascii_lowercase();
    let mut entries = Vec::new();
    let mut visited = 0usize;
    const MAX_VISITED: usize = 2500;
    let candidate_cap = max_results.saturating_mul(4);

    let mut builder = ignore::WalkBuilder::new(&canon_root);
    builder
        .follow_links(false)
        .hidden(!include_ignored)
        .git_ignore(!include_ignored)
        .ignore(!include_ignored)
        .git_exclude(!include_ignored)
        .git_global(false)
        .parents(false)
        .require_git(false)
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(|entry| {
            entry.depth() == 0
                || !matches!(entry.file_name().to_str(), Some(".git" | ".jj"))
        });

    for entry in builder.build().flatten() {
        if entry.depth() == 0 {
            continue;
        }
        visited += 1;
        if visited > MAX_VISITED || entries.len() >= candidate_cap {
            break;
        }
        let path = entry.path();
        let is_dir = if entry.path_is_symlink() {
            let Ok(target) = std::fs::canonicalize(path) else {
                continue;
            };
            let Ok(rel_target) = target.strip_prefix(&canon_root) else {
                continue;
            };
            if has_vcs_component(rel_target) {
                continue;
            }
            target.is_dir()
        } else {
            entry.file_type().is_some_and(|ft| ft.is_dir())
        };
        let Ok(rel) = path.strip_prefix(&canon_root) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if needle.is_empty() || matches_query(&needle, &[&rel_str]) {
            entries.push(SessionSearchEntry {
                path: rel_str,
                kind: if is_dir {
                    SessionSearchEntryKind::Dir
                } else {
                    SessionSearchEntryKind::File
                },
            });
        }
    }

    entries.sort_by(|a, b| {
        let a_exact = a.path.to_ascii_lowercase().contains(&needle);
        let b_exact = b.path.to_ascii_lowercase().contains(&needle);
        b_exact
            .cmp(&a_exact)
            .then_with(|| a.path.len().cmp(&b.path.len()))
            .then_with(|| a.path.cmp(&b.path))
    });
    entries.truncate(max_results);
    entries
}

async fn invalidate_local_search_index(inner: &Arc<Inner>, session_key: &str) {
    let Some(session_id) = session_key.strip_prefix("local:") else {
        return;
    };
    let search = Arc::clone(&inner.search);
    let session_id = session_id.to_string();
    let _ = tokio::task::spawn_blocking(move || search.invalidate_session(&session_id)).await;
}

fn resolve_contained_local_path(
    root: &str,
    rel_path: &str,
    allow_empty: bool,
) -> Result<(PathBuf, PathBuf), RpcError> {
    if root.contains('\0') || rel_path.contains('\0') {
        return Err(rpc_error("invalid_path", "path contains NUL byte"));
    }
    if root.is_empty() {
        return Err(rpc_error("invalid_path", "workspace root must not be empty"));
    }
    let root_expanded = if root == "~" {
        pt_fleet::home_dir()
    } else if let Some(rest) = root.strip_prefix("~/") {
        pt_fleet::home_dir().join(rest)
    } else {
        PathBuf::from(root)
    };
    let canon_root = std::fs::canonicalize(&root_expanded).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            rpc_error("not_found", format!("workspace root not found: {root}"))
        } else {
            rpc_error("io_error", format!("failed to access workspace root: {e}"))
        }
    })?;
    if !canon_root.is_dir() {
        return Err(rpc_error("not_a_directory", "workspace root is not a directory"));
    }
    if rel_path.starts_with('/') || rel_path.starts_with('\\') {
        return Err(rpc_error("path_outside_root", format!("path escapes workspace root: {rel_path}")));
    }
    let mut clean = PathBuf::new();
    for comp in Path::new(rel_path).components() {
        match comp {
            std::path::Component::CurDir => {}
            std::path::Component::Normal(part) => clean.push(part),
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_) => {
                return Err(rpc_error(
                    "path_outside_root",
                    format!("path escapes workspace root: {rel_path}"),
                ));
            }
        }
    }
    if !allow_empty && clean.as_os_str().is_empty() {
        return Err(rpc_error("invalid_path", "relative path must not be empty"));
    }
    let candidate = if clean.as_os_str().is_empty() {
        canon_root.clone()
    } else {
        canon_root.join(&clean)
    };
    let canon_target = std::fs::canonicalize(&candidate).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            rpc_error("not_found", format!("path not found: {rel_path}"))
        } else {
            rpc_error("io_error", format!("failed to resolve path: {e}"))
        }
    })?;
    if !canon_target.starts_with(&canon_root) {
        return Err(rpc_error(
            "path_outside_root",
            format!("path escapes workspace root: {rel_path}"),
        ));
    }
    Ok((canon_root, canon_target))
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn macos_app_bundle_candidates(name: &str) -> &'static [&'static str] {
    #[cfg(target_os = "macos")]
    {
        match name {
            "cursor" => &["/Applications/Cursor.app/Contents/Resources/app/bin/cursor"],
            "code" => &["/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"],
            "zed" => &["/Applications/Zed.app/Contents/MacOS/cli"],
            _ => &[],
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = name;
        &[]
    }
}

fn resolve_executable_in_dirs(
    name: &str,
    path_env: Option<&std::ffi::OsStr>,
    fallback_dirs: &[&Path],
) -> Option<PathBuf> {
    if name.is_empty() {
        return None;
    }
    if name.contains(std::path::MAIN_SEPARATOR) || name.contains('/') {
        let candidate = PathBuf::from(name);
        return is_executable_file(&candidate).then_some(candidate);
    }
    if let Some(paths) = path_env {
        for dir in std::env::split_paths(paths) {
            let candidate = dir.join(name);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    for fallback_dir in fallback_dirs {
        let candidate = fallback_dir.join(name);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    for app_bin in macos_app_bundle_candidates(name) {
        let candidate = PathBuf::from(app_bin);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn find_executable_path(name: &str) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    let fallback_dirs = [Path::new("/opt/homebrew/bin"), Path::new("/usr/local/bin")];
    #[cfg(not(target_os = "macos"))]
    let fallback_dirs: [&Path; 0] = [];
    let path_env = std::env::var_os("PATH");
    resolve_executable_in_dirs(name, path_env.as_deref(), &fallback_dirs)
}

fn editor_args(program: &str, target: &Path, line: Option<u32>) -> Vec<String> {
    let path_str = target.to_string_lossy().into_owned();
    let line = line.filter(|&l| l > 0);
    let base = Path::new(program)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(program)
        .to_ascii_lowercase();
    match base.as_str() {
        "cursor" | "code" | "code-insiders" | "codium" => match line {
            Some(l) => vec!["--goto".to_string(), format!("{path_str}:{l}")],
            None => vec![path_str],
        },
        "zed" | "subl" | "sublime" => match line {
            Some(l) => vec![format!("{path_str}:{l}")],
            None => vec![path_str],
        },
        "vim" | "nvim" | "vi" | "nano" | "emacs" => match line {
            Some(l) => vec![format!("+{l}"), path_str],
            None => vec![path_str],
        },
        _ => vec![path_str],
    }
}

fn resolve_editor_command(
    target: &Path,
    line: Option<u32>,
    explicit: Option<&str>,
    resolve_bin: impl Fn(&str) -> Option<PathBuf>,
) -> Result<(String, Vec<String>), RpcError> {
    #[cfg(target_os = "macos")]
    let fallback_opener = "/usr/bin/open";
    #[cfg(not(target_os = "macos"))]
    let fallback_opener = "xdg-open";

    if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return match raw.to_ascii_lowercase().as_str() {
            "default" => Ok((
                fallback_opener.to_string(),
                vec![target.to_string_lossy().into_owned()],
            )),
            ed @ ("cursor" | "code" | "zed") => {
                let program = resolve_bin(ed)
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|| ed.to_string());
                Ok((program, editor_args(ed, target, line)))
            }
            other => Err(rpc_error(
                "invalid_editor",
                format!("unsupported editor: {other}"),
            )),
        };
    }

    for env_key in ["VISUAL", "EDITOR"] {
        if let Ok(val) = std::env::var(env_key) {
            if let Some(prog) = val.split_whitespace().next().filter(|s| !s.is_empty()) {
                if let Some(resolved) = resolve_bin(prog) {
                    return Ok((
                        resolved.to_string_lossy().into_owned(),
                        editor_args(prog, target, line),
                    ));
                }
            }
        }
    }

    for cand in ["cursor", "code", "zed"] {
        if let Some(resolved) = resolve_bin(cand) {
            return Ok((
                resolved.to_string_lossy().into_owned(),
                editor_args(cand, target, line),
            ));
        }
    }

    Ok((
        fallback_opener.to_string(),
        vec![target.to_string_lossy().into_owned()],
    ))
}

fn run_external_command(inner: &Inner, program: &str, args: &[String]) -> Result<(), RpcError> {
    let custom = inner
        .external_launcher
        .lock()
        .ok()
        .and_then(|g| g.clone());
    if let Some(launcher) = custom {
        return launcher(program, args)
            .map_err(|e| rpc_error("open_failed", format!("external launcher failed: {e}")));
    }
    let status = std::process::Command::new(program).args(args).status();
    match status {
        Ok(s) if s.success() => Ok(()),
        Ok(s) => Err(rpc_error(
            "open_failed",
            format!("{program} exited with {s}"),
        )),
        Err(e) => Err(rpc_error(
            "open_failed",
            format!("failed to launch {program}: {e}"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pt_fleet::{MockRemoteSession, MockSshRunner};

    #[test]
    fn project_identity_scopes_the_same_path_to_each_machine() {
        let path = "/work/atlas";
        let (local, _, _) = canonicalize_project_for_host("local", path);
        let (dev, remote_path, name) = canonicalize_project_for_host("ssh:dev", "/work//atlas/");
        let (build, _, _) = canonicalize_project_for_host("ssh:build", path);
        assert_ne!(local, dev);
        assert_ne!(dev, build);
        assert_eq!(dev, canonicalize_project_for_host("ssh:dev", path).0);
        assert_eq!(remote_path, path);
        assert_eq!(name, "atlas");
        assert_eq!(remote_label_for_host("ssh:dev").as_deref(), Some("dev"));
        assert_eq!(remote_label_for_host("local"), None);
    }

    #[test]
    fn reload_combines_http_and_sse_diagnostics_without_duplicates() {
        let mut http = reload_status_from_error(&ClientError::Decode("invalid".into()));
        http.unknown_fields = vec!["shared".into(), "http".into()];
        let mut sse = http.clone();
        sse.unknown_fields = vec!["shared".into(), "event".into()];
        sse.failed.push("providers".into());
        sse.deferred = true;

        let merged = merge_needs_attention(sse, http);
        assert_eq!(merged.unknown_fields, ["event", "http", "shared"]);
        assert_eq!(merged.failed, ["providers"]);
        assert!(merged.deferred);
    }

    #[tokio::test]
    async fn ssh_get_vcs_file_lines_validates_host_config_and_rejects_removed_host() {
        let base = std::env::temp_dir().join(format!(
            "pt-core-ssh-jj-lines-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let state_dir = base.join("state");
        let data_dir = base.join("data");
        std::fs::create_dir_all(&state_dir).expect("state_dir");
        std::fs::create_dir_all(&data_dir).expect("data_dir");

        let mock_ssh = Arc::new(MockSshRunner::new());
        mock_ssh.add_session(
            "box-jj",
            MockRemoteSession::new("0simjj", "/remote/repo", 4123, "tok-jj"),
        );
        mock_ssh.set_jj_file(
            "box-jj",
            "src/app.rs",
            "line 1\nline 2\nline 3\nline 4\nline 5\n",
        );

        let core = Core::with_ssh_runner(
            CoreOptions {
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                ..CoreOptions::default()
            },
            mock_ssh.clone(),
        )
        .await
        .expect("core");

        let cfg = core
            .rpc(json!({
                "type": "configure_ssh_hosts",
                "hosts": [{ "alias": "box-jj" }]
            }))
            .await;
        assert_eq!(cfg["ok"], true, "configure_ssh_hosts failed: {cfg}");

        // 1. Valid configured SSH host succeeds via `jj file show`.
        let ok = core
            .rpc(json!({
                "type": "get_vcs_file_lines",
                "session_key": "ssh:box-jj:0simjj",
                "resolved_to_commit": "a".repeat(40), "operation_id":"b".repeat(128),
                "side": "new",
                "path": "src/app.rs",
                "start_line": 2,
                "end_line": 4
            }))
            .await;
        assert_eq!(ok["ok"], true, "get_vcs_file_lines failed: {ok}");
        assert_eq!(ok["data"]["path"], "src/app.rs");
        assert_eq!(ok["data"]["start_line"], 2);
        assert_eq!(ok["data"]["end_line"], 4);
        assert_eq!(ok["data"]["lines"], json!(["line 2", "line 3", "line 4"]));
        assert_eq!(ok["data"]["total_lines"], 5);
        assert_eq!(ok["data"]["has_more"], true);
        assert_eq!(ok["data"]["truncated"], false);

        let file_show_calls_before = mock_ssh
            .recorded_commands()
            .into_iter()
            .filter(|(alias, cmd)| alias == "box-jj" && cmd.contains("'file' 'show'"))
            .count();
        assert_eq!(file_show_calls_before, 1);

        // 2. Removing the SSH host from configured hosts rejects stale session requests
        //    with `unknown_host` without spawning `ssh`.
        core.inner.fleet.lock().await.ssh_hosts.clear();
        let err = core
            .rpc(json!({
                "type": "get_vcs_file_lines",
                "session_key": "ssh:box-jj:0simjj",
                "resolved_to_commit": "a".repeat(40), "operation_id":"b".repeat(128),
                "side": "new",
                "path": "src/app.rs",
                "start_line": 1,
                "end_line": 2
            }))
            .await;
        assert_eq!(err["ok"], false, "expected unknown_host error, got: {err}");
        assert_eq!(err["error"]["code"], "unknown_host");

        let file_show_calls_after = mock_ssh
            .recorded_commands()
            .into_iter()
            .filter(|(alias, cmd)| alias == "box-jj" && cmd.contains("'file' 'show'"))
            .count();
        assert_eq!(
            file_show_calls_after, 1,
            "must not spawn ssh when host config is removed"
        );

        drop(core);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn sleep_inhibitor_tracks_pref_turns_and_drop() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct MockProcess {
            stops: Arc<AtomicUsize>,
        }
        impl SleepProcess for MockProcess {
            fn stop(&mut self) {
                self.stops.fetch_add(1, Ordering::SeqCst);
            }
        }
        struct MockSpawner {
            spawns: Arc<AtomicUsize>,
            stops: Arc<AtomicUsize>,
        }
        impl SleepSpawner for MockSpawner {
            fn spawn(&self, _pid: u32) -> std::io::Result<Box<dyn SleepProcess>> {
                self.spawns.fetch_add(1, Ordering::SeqCst);
                Ok(Box::new(MockProcess {
                    stops: Arc::clone(&self.stops),
                }))
            }
        }

        let spawns = Arc::new(AtomicUsize::new(0));
        let stops = Arc::new(AtomicUsize::new(0));
        let spawner = Arc::new(MockSpawner {
            spawns: Arc::clone(&spawns),
            stops: Arc::clone(&stops),
        });

        {
            let mut inhibitor = SleepInhibitor::with_spawner(spawner);
            // Disabled pref -> never spawns even when turn is running.
            inhibitor.sync(false, true);
            assert!(!inhibitor.is_active());
            assert_eq!(spawns.load(Ordering::SeqCst), 0);

            // Enabled pref + idle -> does not spawn.
            inhibitor.sync(true, false);
            assert!(!inhibitor.is_active());
            assert_eq!(spawns.load(Ordering::SeqCst), 0);

            // Enabled pref + active turn -> spawns once.
            inhibitor.sync(true, true);
            assert!(inhibitor.is_active());
            assert_eq!(spawns.load(Ordering::SeqCst), 1);

            // Repeated sync while still active -> does not respawn.
            inhibitor.sync(true, true);
            assert!(inhibitor.is_active());
            assert_eq!(spawns.load(Ordering::SeqCst), 1);
            assert_eq!(stops.load(Ordering::SeqCst), 0);

            // Turn goes idle -> stops and reaps.
            inhibitor.sync(true, false);
            assert!(!inhibitor.is_active());
            assert_eq!(stops.load(Ordering::SeqCst), 1);

            // Turn starts again, then pref disabled -> stops.
            inhibitor.sync(true, true);
            assert_eq!(spawns.load(Ordering::SeqCst), 2);
            inhibitor.sync(false, true);
            assert!(!inhibitor.is_active());
            assert_eq!(stops.load(Ordering::SeqCst), 2);

            // Active at drop -> drop releases cleanly.
            inhibitor.sync(true, true);
            assert_eq!(spawns.load(Ordering::SeqCst), 3);
        }
        assert_eq!(stops.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn badge_count_counts_waiting_and_unread_deduplicated_per_session() {
        let make_session =
            |key: &str, waiting: bool, unread: bool, unread_error: bool| SessionSummary {
                session_key: key.to_string(),
                host_id: "local".to_string(),
                remote_host_label: None,
                session_id: key.to_string(),
                project_path: "/tmp/p".to_string(),
                project_name: "p".to_string(),
                title: key.to_string(),
                starred: false,
                started_at: None,
                last_active_at_ms: None,
                last_user_prompt_at_ms: None,
                latest_fyi: None,
                harness_type: None,
                lifecycle: SessionLifecycleState::Live,
                activity: SessionActivitySummary {
                    turn_in_flight: false,
                    active_job_count: 0,
                    active_service_count: 0,
                    waiting_interrogative: waiting.then(|| WaitingInterrogativeSummary {
                        id: "q1".to_string(),
                        kind: InterrogativeKindTag::Permission,
                        summary: None,
                    }),
                    unread_completion: unread,
                    unread_error,
                    discreet_error: unread_error.then(|| "Turn failed".to_string()),
                    error_domains: pt_bridge::SessionErrorDomains::default(),
                },
                warm_cache: WarmCacheStatus::UnknownOrCold { pause_reason: None },
                archive_risk: ArchiveRiskSummary {
                    requires_double_confirm: false,
                    at_risk_items: Vec::new(),
                },
            };

        let mut viewed_error = make_session("local:viewed-err", false, false, false);
        viewed_error.activity.discreet_error = Some("Already viewed failure".to_string());

        let sessions = vec![
            make_session("local:idle", false, false, false),
            make_session("local:waiting", true, false, false),
            make_session("local:unread", false, true, false),
            make_session("local:both", true, true, false),
            make_session("local:unviewed-err", false, false, true),
            make_session("local:all-three", true, true, true),
            viewed_error,
        ];
        assert_eq!(compute_attention_badge_count(&sessions), 5);
        assert_eq!(compute_attention_badge_count(&[]), 0);
    }

    #[tokio::test]
    async fn clear_session_notifications_clears_unviewed_error_and_updates_badge() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-clear-err-badge-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&tmp).expect("create tempdir");
        let cleared_keys = Arc::new(StdMutex::new(Vec::<String>::new()));
        let cleared_cb = Arc::clone(&cleared_keys);
        let options = CoreOptions {
            state_dir_override: Some(tmp.join("state")),
            polytoken_data_dir_override: Some(tmp.join("data")),
            on_clear_session_notifications: Some(Arc::new(move |key: String| {
                cleared_cb.lock().expect("lock").push(key);
            })),
            ..Default::default()
        };
        let core = Core::with_options(options).await.expect("core init");

        let mut summary = SessionSummary {
            session_key: "local:err-1".to_string(),
            host_id: "local".to_string(),
            remote_host_label: None,
            session_id: "err-1".to_string(),
            project_path: "/tmp/p".to_string(),
            project_name: "p".to_string(),
            title: "Broken build".to_string(),
            starred: false,
            started_at: Some("2026-12-20T10:00:00Z".to_string()),
            last_active_at_ms: Some(1_797_760_800_000),
            last_user_prompt_at_ms: None,
            latest_fyi: None,
            harness_type: None,
            lifecycle: SessionLifecycleState::Live,
            activity: SessionActivitySummary::default(),
            warm_cache: WarmCacheStatus::UnknownOrCold { pause_reason: None },
            archive_risk: empty_risk(),
        };
        {
            let mut fleet = core.inner.fleet.lock().await;
            fleet.order.push("local:err-1".to_string());
            fleet.sessions.insert(
                "local:err-1".to_string(),
                SessionRuntime {
                    summary: summary.clone(),
                    session_dir: None,
                    record: None,
                    token: None,
                    ssh_alias: None,
                    artifacts: Vec::new(),
                    acknowledged_error: None,
                },
            );
        }

        // Drive runtime summaries from the authoritative SessionActivityMachine.
        let mut machine = SessionActivityMachine::new();
        machine.apply(ActivityTransition::TurnStarted {
            turn_id: "t1".into(),
        });
        machine.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: pt_client::TurnOutcomeClass::Failed {
                message: "Turn failed".into(),
            },
        });
        summary.activity = machine.summary(0, 0, None);
        summary.last_user_prompt_at_ms = Some(500);
        summary.last_active_at_ms = Some(1_797_760_900_000);
        assert!(update_runtime_summary(&core.inner, "local:err-1", summary.clone()).await);
        core.inner.emit_sessions_updated().await;
        assert_eq!(core.current_attention_badge_count(), 1);
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get("local:err-1").expect("runtime");
            assert!(rt.summary.activity.unread_error);
            assert_eq!(rt.summary.last_active_at_ms, Some(1_797_760_900_000));
        }

        // Focusing/clearing notifications clears unread_error and drops badge to 0.
        let resp = core
            .rpc(json!({
                "type": "clear_session_notifications",
                "session_key": "local:err-1"
            }))
            .await;
        assert_eq!(resp["ok"], json!(true));
        machine.apply(ActivityTransition::ClearNotifications);
        assert_eq!(core.current_attention_badge_count(), 0);
        assert_eq!(
            *cleared_keys.lock().expect("lock"),
            vec!["local:err-1".to_string()]
        );

        // Re-reporting the same acknowledged error does not re-increment the badge.
        summary.activity = machine.summary(0, 0, None);
        assert!(!update_runtime_summary(&core.inner, "local:err-1", summary.clone()).await);
        assert_eq!(core.current_attention_badge_count(), 0);

        // Starting a new turn and failing again with the exact same "Turn failed" text
        // must NOT be suppressed by the previous acknowledgement and must bump badge to 1.
        machine.apply(ActivityTransition::TurnStarted {
            turn_id: "t2".into(),
        });
        let mut running = summary.clone();
        running.activity = machine.summary(0, 0, None);
        assert!(update_runtime_summary(&core.inner, "local:err-1", running).await);
        assert_eq!(core.current_attention_badge_count(), 0);

        machine.apply(ActivityTransition::TurnOutcome {
            turn_id: "t2".into(),
            outcome: pt_client::TurnOutcomeClass::Failed {
                message: "Turn failed".into(),
            },
        });
        let mut second_failure = summary.clone();
        second_failure.activity = machine.summary(0, 0, None);
        second_failure.last_active_at_ms = Some(1_797_761_000_000);
        assert!(update_runtime_summary(&core.inner, "local:err-1", second_failure.clone()).await);
        core.inner.emit_sessions_updated().await;
        assert_eq!(core.current_attention_badge_count(), 1);
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get("local:err-1").expect("runtime");
            assert!(rt.summary.activity.unread_error);
            assert_eq!(rt.acknowledged_error, None);
        }

        // A completed turn followed by a cancellation must NOT keep a stale unread_completion
        // badge (no ORing previous unread_completion into the authoritative machine summary).
        machine.apply(ActivityTransition::TurnStarted {
            turn_id: "t3".into(),
        });
        machine.apply(ActivityTransition::TurnOutcome {
            turn_id: "t3".into(),
            outcome: pt_client::TurnOutcomeClass::Completed,
        });
        let mut completed = second_failure.clone();
        completed.activity = machine.summary(0, 0, None);
        assert!(update_runtime_summary(&core.inner, "local:err-1", completed).await);
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get("local:err-1").expect("runtime");
            assert!(rt.summary.activity.unread_completion);
        }
        machine.apply(ActivityTransition::TurnStarted {
            turn_id: "t4".into(),
        });
        machine.apply(ActivityTransition::TurnOutcome {
            turn_id: "t4".into(),
            outcome: pt_client::TurnOutcomeClass::Cancelled,
        });
        let mut cancelled = second_failure.clone();
        cancelled.activity = machine.summary(0, 0, None);
        assert!(update_runtime_summary(&core.inner, "local:err-1", cancelled).await);
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get("local:err-1").expect("runtime");
            assert!(!rt.summary.activity.unread_completion);
            assert!(!rt.summary.activity.unread_error);
        }

        // Background tracker: acknowledging a failed turn and then observing a genuinely new
        // failed turn with the same "Turn failed" text must clear acknowledgement and set unread_error.
        let mut tracker = BackgroundTracker::default();
        tracker.activity.apply(ActivityTransition::TurnStarted {
            turn_id: "t1".into(),
        });
        tracker.activity.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: pt_client::TurnOutcomeClass::Failed {
                message: "Turn failed".into(),
            },
        });
        tracker
            .activity
            .apply(ActivityTransition::ClearNotifications);
        assert!(!tracker.activity.unread_error());
        tracker.activity.apply(ActivityTransition::TurnStarted {
            turn_id: "t2".into(),
        });
        tracker.activity.apply(ActivityTransition::TurnOutcome {
            turn_id: "t2".into(),
            outcome: pt_client::TurnOutcomeClass::Failed {
                message: "Turn failed".into(),
            },
        });
        assert!(tracker.activity.unread_error());

        // Older last_active_at_ms does not regress the stored max timestamp.
        let mut older = second_failure;
        older.activity = machine.summary(0, 0, None);
        older.last_user_prompt_at_ms = Some(100);
        older.last_active_at_ms = Some(1_797_760_100_000);
        assert!(!update_runtime_summary(&core.inner, "local:err-1", older).await);
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get("local:err-1").expect("runtime");
            assert_eq!(rt.summary.last_user_prompt_at_ms, Some(500));
            assert_eq!(rt.summary.last_active_at_ms, Some(1_797_761_000_000));
        }

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn badge_count_retries_initial_delivery_until_sink_ready() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let tmp = std::env::temp_dir().join(format!(
            "pt-core-badge-retry-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&tmp).expect("create tempdir");
        let ready = Arc::new(AtomicBool::new(false));
        let delivered = Arc::new(StdMutex::new(Vec::<usize>::new()));

        let ready_cb = Arc::clone(&ready);
        let delivered_cb = Arc::clone(&delivered);
        let options = CoreOptions {
            state_dir_override: Some(tmp.join("state")),
            polytoken_data_dir_override: Some(tmp.join("data")),
            on_badge_count_change: Some(Arc::new(move |count: usize| {
                if !ready_cb.load(Ordering::SeqCst) {
                    return false;
                }
                delivered_cb.lock().expect("lock").push(count);
                true
            })),
            ..Default::default()
        };

        let core = Core::with_options(options).await.expect("core init");
        // Simulate pre-existing attention sessions before the main window is created.
        let sessions = vec![
            SessionSummary {
                session_key: "local:s1".to_string(),
                host_id: "local".to_string(),
                remote_host_label: None,
                session_id: "s1".to_string(),
                project_path: "/tmp/p".to_string(),
                project_name: "p".to_string(),
                title: "s1".to_string(),
                starred: false,
                started_at: None,
                last_active_at_ms: None,
                last_user_prompt_at_ms: None,
                latest_fyi: None,
                harness_type: None,
                lifecycle: SessionLifecycleState::Live,
                activity: SessionActivitySummary {
                    turn_in_flight: false,
                    active_job_count: 0,
                    active_service_count: 0,
                    waiting_interrogative: Some(WaitingInterrogativeSummary {
                        id: "q1".to_string(),
                        kind: InterrogativeKindTag::Permission,
                        summary: None,
                    }),
                    unread_completion: false,
                    unread_error: false,
                    discreet_error: None,
                    error_domains: pt_bridge::SessionErrorDomains::default(),
                },
                warm_cache: WarmCacheStatus::UnknownOrCold { pause_reason: None },
                archive_risk: ArchiveRiskSummary {
                    requires_double_confirm: false,
                    at_risk_items: Vec::new(),
                },
            },
            SessionSummary {
                session_key: "local:s2".to_string(),
                host_id: "local".to_string(),
                remote_host_label: None,
                session_id: "s2".to_string(),
                project_path: "/tmp/p".to_string(),
                project_name: "p".to_string(),
                title: "s2".to_string(),
                starred: false,
                started_at: None,
                last_active_at_ms: None,
                last_user_prompt_at_ms: None,
                latest_fyi: None,
                harness_type: None,
                lifecycle: SessionLifecycleState::Live,
                activity: SessionActivitySummary {
                    turn_in_flight: false,
                    active_job_count: 0,
                    active_service_count: 0,
                    waiting_interrogative: None,
                    unread_completion: true,
                    unread_error: false,
                    discreet_error: None,
                    error_domains: pt_bridge::SessionErrorDomains::default(),
                },
                warm_cache: WarmCacheStatus::UnknownOrCold { pause_reason: None },
                archive_risk: ArchiveRiskSummary {
                    requires_double_confirm: false,
                    at_risk_items: Vec::new(),
                },
            },
        ];

        // While window/sink is not ready, delivery returns false and is NOT cached.
        core.inner.sync_desktop_state(&sessions);
        assert_eq!(core.current_attention_badge_count(), 2);
        assert!(delivered.lock().expect("lock").is_empty());

        // Once window/sink is ready, sync_badge_count delivers the initial count of 2.
        ready.store(true, Ordering::SeqCst);
        core.sync_badge_count();
        assert_eq!(*delivered.lock().expect("lock"), vec![2]);

        // Subsequent unchanged syncs are suppressed.
        core.sync_badge_count();
        core.inner.sync_desktop_state(&sessions);
        assert_eq!(*delivered.lock().expect("lock"), vec![2]);

        // A changed count (0) is delivered.
        core.inner.sync_desktop_state(&[]);
        assert_eq!(core.current_attention_badge_count(), 0);
        assert_eq!(*delivered.lock().expect("lock"), vec![2, 0]);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn badge_count_notification_activated_emits_bridge_event() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-notif-activated-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&tmp).expect("create tempdir");
        let options = CoreOptions {
            state_dir_override: Some(tmp.join("state")),
            polytoken_data_dir_override: Some(tmp.join("data")),
            ..Default::default()
        };
        let core = Core::with_options(options).await.expect("core init");
        let mut rx = core.subscribe();

        core.activate_notification("local:session-42");
        let raw = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("event within timeout")
            .expect("event payload");
        let parsed: BridgeEvent = serde_json::from_value(raw).expect("valid BridgeEvent");
        assert_eq!(
            parsed,
            BridgeEvent::NotificationActivated {
                session_key: "local:session-42".to_string()
            }
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    type RecordedLauncherCalls = Arc<StdMutex<Vec<(String, Vec<String>)>>>;

    async fn make_open_in_test_core(base: &Path) -> (Core, RecordedLauncherCalls) {
        let state_dir = base.join("state");
        let data_dir = base.join("data");
        std::fs::create_dir_all(&state_dir).expect("state_dir");
        std::fs::create_dir_all(&data_dir).expect("data_dir");
        let core = Core::with_ssh_runner(
            CoreOptions {
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/usr/bin/true")),
                ..CoreOptions::default()
            },
            Arc::new(MockSshRunner::new()),
        )
        .await
        .expect("core");
        let calls: RecordedLauncherCalls = Arc::new(StdMutex::new(Vec::new()));
        let calls_ref = Arc::clone(&calls);
        core.set_external_launcher(Arc::new(move |prog, args| {
            calls_ref
                .lock()
                .expect("lock calls")
                .push((prog.to_string(), args.to_vec()));
            Ok(())
        }));
        (core, calls)
    }

    #[tokio::test]
    async fn open_in_editor_rejects_remote_and_path_traversal() {
        let base = std::env::temp_dir().join(format!(
            "pt-core-open-in-editor-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let root = base.join("repo");
        let outside = base.join("secret.txt");
        std::fs::create_dir_all(root.join("src")).expect("repo/src");
        std::fs::write(root.join("src/lib.rs"), "fn main() {}\n").expect("lib.rs");
        std::fs::write(&outside, "secret\n").expect("outside");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, root.join("src/escape_link")).expect("symlink");

        let (core, calls) = make_open_in_test_core(&base).await;

        let remote = core
            .rpc(json!({
                "type": "open_in_editor",
                "host_id": "ssh:devbox",
                "root": root.to_string_lossy(),
                "rel_path": "src/lib.rs"
            }))
            .await;
        assert_eq!(remote["ok"], false);
        assert_eq!(remote["error"]["code"], "unsupported_remote");
        assert_eq!(remote["error"]["message"], "Not available over SSH yet");

        let traversal = core
            .rpc(json!({
                "type": "open_in_editor",
                "host_id": "local",
                "root": root.to_string_lossy(),
                "rel_path": "../secret.txt"
            }))
            .await;
        assert_eq!(traversal["ok"], false);
        assert_eq!(traversal["error"]["code"], "path_outside_root");

        #[cfg(unix)]
        {
            let symlink_escape = core
                .rpc(json!({
                    "type": "open_in_editor",
                    "host_id": "local",
                    "root": root.to_string_lossy(),
                    "rel_path": "src/escape_link"
                }))
                .await;
            assert_eq!(symlink_escape["ok"], false);
            assert_eq!(symlink_escape["error"]["code"], "path_outside_root");
        }

        assert!(calls.lock().expect("calls").is_empty());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn open_in_editor_passes_goto_and_zed_line_args() {
        let base = std::env::temp_dir().join(format!(
            "pt-core-open-in-args-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let root = base.join("repo");
        std::fs::create_dir_all(root.join("src")).expect("repo/src");
        let file = root.join("src/main.rs");
        std::fs::write(&file, "fn main() {}\n").expect("main.rs");
        let canon_file = std::fs::canonicalize(&file).expect("canon file");

        let (core, calls) = make_open_in_test_core(&base).await;

        let res_cursor = core
            .rpc(json!({
                "type": "open_in_editor",
                "host_id": "local",
                "root": root.to_string_lossy(),
                "rel_path": "src/main.rs",
                "line": 42,
                "editor": "cursor"
            }))
            .await;
        assert_eq!(res_cursor["ok"], true, "cursor res: {res_cursor}");

        let res_code = core
            .rpc(json!({
                "type": "open_in_editor",
                "host_id": "local",
                "root": root.to_string_lossy(),
                "rel_path": "src/main.rs",
                "line": 7,
                "editor": "code"
            }))
            .await;
        assert_eq!(res_code["ok"], true, "code res: {res_code}");

        let res_zed = core
            .rpc(json!({
                "type": "open_in_editor",
                "host_id": "local",
                "root": root.to_string_lossy(),
                "rel_path": "src/main.rs",
                "line": 99,
                "editor": "zed"
            }))
            .await;
        assert_eq!(res_zed["ok"], true, "zed res: {res_zed}");

        let recorded = calls.lock().expect("calls").clone();
        assert_eq!(recorded.len(), 3);
        let expected_cursor = find_executable_path("cursor")
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| "cursor".to_string());
        let expected_code = find_executable_path("code")
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| "code".to_string());
        let expected_zed = find_executable_path("zed")
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| "zed".to_string());
        assert_eq!(
            recorded[0],
            (
                expected_cursor,
                vec!["--goto".to_string(), format!("{}:42", canon_file.display())]
            )
        );
        assert_eq!(
            recorded[1],
            (
                expected_code,
                vec!["--goto".to_string(), format!("{}:7", canon_file.display())]
            )
        );
        assert_eq!(
            recorded[2],
            (
                expected_zed,
                vec![format!("{}:99", canon_file.display())]
            )
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn open_in_editor_resolves_and_launches_full_fallback_executable_under_restricted_path() {
        let base = std::env::temp_dir().join(format!(
            "pt-core-open-in-fallback-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let restricted_path_dir = base.join("empty-path");
        let fallback_dir = base.join("fallback-bin");
        let repo = base.join("repo");
        std::fs::create_dir_all(&restricted_path_dir).expect("empty-path");
        std::fs::create_dir_all(&fallback_dir).expect("fallback-bin");
        std::fs::create_dir_all(&repo).expect("repo");

        let target = repo.join("lib.rs");
        std::fs::write(&target, "fn main() {}\n").expect("lib.rs");
        let marker_out = base.join("launched-args.txt");
        let fake_cursor = fallback_dir.join("cursor");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::write(
                &fake_cursor,
                format!(
                    "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{}\"\n",
                    marker_out.display()
                ),
            )
            .expect("write fake cursor");
            std::fs::set_permissions(&fake_cursor, std::fs::Permissions::from_mode(0o755))
                .expect("chmod fake cursor");
        }
        #[cfg(not(unix))]
        {
            std::fs::write(&fake_cursor, "").expect("write fake cursor");
        }

        // Under a restricted PATH that excludes fallback_dir, discovery must still resolve
        // and return the full executable path (not bare "cursor").
        let (program, args) = resolve_editor_command(
            &target,
            Some(12),
            Some("cursor"),
            |name| {
                resolve_executable_in_dirs(
                    name,
                    Some(restricted_path_dir.as_os_str()),
                    &[fallback_dir.as_path()],
                )
            },
        )
        .expect("resolve explicit cursor");
        assert_eq!(program, fake_cursor.to_string_lossy());
        assert_eq!(
            args,
            vec!["--goto".to_string(), format!("{}:12", target.display())]
        );

        let (auto_program, auto_args) = resolve_editor_command(
            &target,
            Some(5),
            None,
            |name| {
                if name == "cursor" {
                    resolve_executable_in_dirs(
                        name,
                        Some(restricted_path_dir.as_os_str()),
                        &[fallback_dir.as_path()],
                    )
                } else {
                    None
                }
            },
        )
        .expect("resolve fallback cursor");
        assert_eq!(auto_program, fake_cursor.to_string_lossy());
        assert_eq!(
            auto_args,
            vec!["--goto".to_string(), format!("{}:5", target.display())]
        );

        // Verify launching the resolved full path actually executes without needing fallback_dir in PATH.
        #[cfg(unix)]
        {
            let status = std::process::Command::new(&program)
                .env("PATH", &restricted_path_dir)
                .args(&args)
                .status()
                .expect("launch resolved full path");
            assert!(status.success(), "resolved full path should execute cleanly");
            let written = std::fs::read_to_string(&marker_out).expect("read marker");
            assert_eq!(
                written.lines().collect::<Vec<_>>(),
                vec!["--goto", &format!("{}:12", target.display())]
            );
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn open_in_terminal_resolves_file_to_parent_dir_and_rejects_remote_and_escape() {
        let base = std::env::temp_dir().join(format!(
            "pt-core-open-in-term-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let root = base.join("repo");
        let sub = root.join("src/nested");
        std::fs::create_dir_all(&sub).expect("repo/src/nested");
        std::fs::write(sub.join("mod.rs"), "// mod\n").expect("mod.rs");
        let canon_sub = std::fs::canonicalize(&sub).expect("canon sub");
        let canon_root = std::fs::canonicalize(&root).expect("canon root");

        let (core, calls) = make_open_in_test_core(&base).await;

        let remote = core
            .rpc(json!({
                "type": "open_in_terminal",
                "host_id": "ssh:devbox",
                "root": root.to_string_lossy(),
                "rel_path": "src/nested/mod.rs"
            }))
            .await;
        assert_eq!(remote["ok"], false);
        assert_eq!(remote["error"]["code"], "unsupported_remote");

        let escape = core
            .rpc(json!({
                "type": "open_in_terminal",
                "host_id": "local",
                "root": root.to_string_lossy(),
                "rel_path": "../outside"
            }))
            .await;
        assert_eq!(escape["ok"], false);
        assert_eq!(escape["error"]["code"], "path_outside_root");

        let res_file = core
            .rpc(json!({
                "type": "open_in_terminal",
                "host_id": "local",
                "root": root.to_string_lossy(),
                "rel_path": "src/nested/mod.rs"
            }))
            .await;
        assert_eq!(res_file["ok"], true, "term file res: {res_file}");

        let res_root = core
            .rpc(json!({
                "type": "open_in_terminal",
                "host_id": "local",
                "root": root.to_string_lossy()
            }))
            .await;
        assert_eq!(res_root["ok"], true, "term root res: {res_root}");

        let recorded = calls.lock().expect("calls").clone();
        assert_eq!(recorded.len(), 2);
        #[cfg(target_os = "macos")]
        {
            assert_eq!(
                recorded[0],
                (
                    "/usr/bin/open".to_string(),
                    vec![
                        "-a".to_string(),
                        "Terminal".to_string(),
                        canon_sub.to_string_lossy().into_owned(),
                    ]
                )
            );
            assert_eq!(
                recorded[1],
                (
                    "/usr/bin/open".to_string(),
                    vec![
                        "-a".to_string(),
                        "Terminal".to_string(),
                        canon_root.to_string_lossy().into_owned(),
                    ]
                )
            );
        }
        #[cfg(not(target_os = "macos"))]
        {
            assert_eq!(
                recorded[0],
                (
                    "x-terminal-emulator".to_string(),
                    vec![
                        "--working-directory".to_string(),
                        canon_sub.to_string_lossy().into_owned(),
                    ]
                )
            );
            assert_eq!(
                recorded[1],
                (
                    "x-terminal-emulator".to_string(),
                    vec![
                        "--working-directory".to_string(),
                        canon_root.to_string_lossy().into_owned(),
                    ]
                )
            );
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn open_in_preserves_leading_and_trailing_spaces_in_paths() {
        let base = std::env::temp_dir().join(format!(
            "pt-core-open-in-spaces-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let root = base.join(" repo with spaces ");
        let spaced_dir = root.join(" dir with spaces ");
        std::fs::create_dir_all(&spaced_dir).expect("spaced dir");
        let leading_file = root.join(" leading.txt");
        let trailing_file = spaced_dir.join("trailing.txt ");
        std::fs::write(&leading_file, "leading\n").expect("leading.txt");
        std::fs::write(&trailing_file, "trailing\n").expect("trailing.txt");

        let canon_leading = std::fs::canonicalize(&leading_file).expect("canon leading");
        let canon_trailing = std::fs::canonicalize(&trailing_file).expect("canon trailing");
        let canon_spaced_dir = std::fs::canonicalize(&spaced_dir).expect("canon spaced dir");

        let (core, calls) = make_open_in_test_core(&base).await;

        let res_leading = core
            .rpc(json!({
                "type": "open_in_editor",
                "host_id": "local",
                "root": root.to_string_lossy(),
                "rel_path": " leading.txt",
                "editor": "code"
            }))
            .await;
        assert_eq!(res_leading["ok"], true, "leading editor res: {res_leading}");

        let res_trailing = core
            .rpc(json!({
                "type": "open_in_editor",
                "host_id": "local",
                "root": root.to_string_lossy(),
                "rel_path": " dir with spaces /trailing.txt ",
                "editor": "code"
            }))
            .await;
        assert_eq!(res_trailing["ok"], true, "trailing editor res: {res_trailing}");

        let res_term = core
            .rpc(json!({
                "type": "open_in_terminal",
                "host_id": "local",
                "root": root.to_string_lossy(),
                "rel_path": " dir with spaces /trailing.txt "
            }))
            .await;
        assert_eq!(res_term["ok"], true, "spaced terminal res: {res_term}");

        let recorded = calls.lock().expect("calls").clone();
        assert_eq!(recorded.len(), 3);
        assert_eq!(
            recorded[0].1,
            vec![canon_leading.to_string_lossy().into_owned()]
        );
        assert_eq!(
            recorded[1].1,
            vec![canon_trailing.to_string_lossy().into_owned()]
        );
        #[cfg(target_os = "macos")]
        {
            assert_eq!(
                recorded[2],
                (
                    "/usr/bin/open".to_string(),
                    vec![
                        "-a".to_string(),
                        "Terminal".to_string(),
                        canon_spaced_dir.to_string_lossy().into_owned(),
                    ]
                )
            );
        }
        #[cfg(not(target_os = "macos"))]
        {
            assert_eq!(
                recorded[2],
                (
                    "x-terminal-emulator".to_string(),
                    vec![
                        "--working-directory".to_string(),
                        canon_spaced_dir.to_string_lossy().into_owned(),
                    ]
                )
            );
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn fleet_error_to_rpc_maps_missing_config_env_and_shell_env_without_leaks() {
        let missing_rpc = fleet_error_to_rpc(FleetError::MissingConfigEnv {
            missing: vec!["ANTHROPIC_API_KEY".to_string(), "CUSTOM_TOKEN".to_string()],
            remediation: "Export them in ~/.zshrc.".to_string(),
        });
        assert_eq!(missing_rpc.code, "missing_config_env");
        assert!(missing_rpc.message.contains("ANTHROPIC_API_KEY"));
        assert!(missing_rpc.message.contains("CUSTOM_TOKEN"));
        assert!(missing_rpc.message.contains("Export them in ~/.zshrc."));
        assert_eq!(
            missing_rpc.raw,
            Some(json!({ "missing": ["ANTHROPIC_API_KEY", "CUSTOM_TOKEN"] }))
        );

        let shell_rpc = fleet_error_to_rpc(FleetError::ShellEnv(
            "Login shell timed out while resolving Polytoken config environment variables."
                .to_string(),
        ));
        assert_eq!(shell_rpc.code, "shell_env_error");
        assert!(shell_rpc.message.contains("timed out"));
        assert_eq!(shell_rpc.raw, None);
    }

    #[test]
    fn resolve_local_artifact_prioritizes_stripped_scratch_before_nested_and_project() {
        let base = std::env::temp_dir().join(format!("pt-local-art-{}", uuid::Uuid::new_v4()));
        let state_dir = base.join("state");
        let data_dir = base.join("data");
        let session_dir = data_dir.join("sessions-v1/sid-1");
        let scratch_dir = session_dir.join("scratch");
        let nested_scratch = scratch_dir.join("scratch");
        let project_dir = base.join("project");
        let project_scratch = project_dir.join("scratch");
        for dir in [&state_dir, &nested_scratch, &project_scratch] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(scratch_dir.join("report.html"), "session-scratch").unwrap();
        std::fs::write(nested_scratch.join("report.html"), "nested-scratch").unwrap();
        std::fs::write(project_scratch.join("report.html"), "project-scratch").unwrap();

        let runtime = SessionRuntime {
            summary: SessionSummary {
                session_key: "local:sid-1".to_string(),
                host_id: "local".to_string(),
                remote_host_label: None,
                session_id: "sid-1".to_string(),
                project_path: project_dir.to_string_lossy().into_owned(),
                project_name: "project".to_string(),
                title: "Test".to_string(),
                starred: false,
                started_at: None,
                last_active_at_ms: None,
                last_user_prompt_at_ms: None,
                latest_fyi: None,
                harness_type: None,
                lifecycle: SessionLifecycleState::Live,
                activity: empty_activity(),
                warm_cache: WarmCacheStatus::UnknownOrCold { pause_reason: None },
                archive_risk: empty_risk(),
            },
            session_dir: Some(session_dir),
            record: None,
            token: None,
            ssh_alias: None,
            artifacts: Vec::new(),
            acknowledged_error: None,
        };

        let resolved =
            resolve_local_artifact(&runtime, &state_dir, &data_dir, "scratch/report.html")
                .expect("should resolve scratch/report.html");
        assert_eq!(resolved.bytes, b"session-scratch");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn remote_artifact_command_enforces_canonical_symlinks_tilde_and_all_scratch_forms() {
        use std::os::unix::fs::symlink;

        let fake_home =
            std::env::temp_dir().join(format!("pt-remote-art-{}", uuid::Uuid::new_v4()));
        let scratch = fake_home.join(".local/share/polytoken/sessions-v1/sid-1/scratch");
        let nested_scratch = scratch.join("scratch");
        let project = fake_home.join("work/project");
        let outside = fake_home.join("outside");
        for dir in [&nested_scratch, &project, &outside] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(scratch.join("report.html"), "scratch-ok").unwrap();
        std::fs::write(nested_scratch.join("report.html"), "nested-wrong").unwrap();
        std::fs::write(project.join("app.html"), "project-ok").unwrap();
        std::fs::write(outside.join("secret.html"), "TOP-SECRET").unwrap();
        std::fs::write(project.join("credential.json"), "{}").unwrap();
        symlink(outside.join("secret.html"), project.join("escape.html")).unwrap();

        let run_sh = |candidates: Vec<String>| {
            let cmd = build_remote_artifact_command(
                "~/.local/share/polytoken/sessions-v1",
                "sid-1",
                "~/work/project",
                &candidates,
            );
            std::process::Command::new("sh")
                .arg("-c")
                .arg(cmd)
                .env("HOME", &fake_home)
                .output()
                .expect("run sh")
        };

        // Form 1: stripped scratch/report.html wins over nested scratch/scratch/report.html
        let out = run_sh(vec![
            "~/.local/share/polytoken/sessions-v1/sid-1/scratch/report.html".into(),
            "~/.local/share/polytoken/sessions-v1/sid-1/scratch/scratch/report.html".into(),
            "~/work/project/scratch/report.html".into(),
        ]);
        assert_eq!(out.status.code(), Some(0));
        let parsed = parse_remote_artifact_output(
            &String::from_utf8_lossy(&out.stdout),
            "scratch/report.html".into(),
        );
        assert_eq!(parsed.bytes, b"scratch-ok");
        assert!(parsed.is_scratch);
        assert_eq!(parsed.project_rel_path, None);

        // Form 2: bare relative in project
        let out = run_sh(vec![
            "~/.local/share/polytoken/sessions-v1/sid-1/scratch/app.html".into(),
            "~/work/project/app.html".into(),
        ]);
        assert_eq!(out.status.code(), Some(0));
        let parsed = parse_remote_artifact_output(
            &String::from_utf8_lossy(&out.stdout),
            "app.html".into(),
        );
        assert_eq!(parsed.bytes, b"project-ok");
        assert!(!parsed.is_scratch);
        assert_eq!(parsed.project_rel_path.as_deref(), Some("app.html"));

        // Form 3: absolute canonical path inside scratch
        let abs_scratch = std::fs::canonicalize(scratch.join("report.html"))
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let out = run_sh(vec![abs_scratch]);
        assert_eq!(out.status.code(), Some(0));
        let parsed = parse_remote_artifact_output(
            &String::from_utf8_lossy(&out.stdout),
            "report.html".into(),
        );
        assert_eq!(parsed.bytes, b"scratch-ok");
        assert!(parsed.is_scratch);
        assert_eq!(parsed.project_rel_path, None);

        // Symlink escaping project root is denied (exit 3)
        let out = run_sh(vec!["~/work/project/escape.html".into()]);
        assert_eq!(out.status.code(), Some(3));

        // credential.json is denied (exit 3)
        let out = run_sh(vec!["~/work/project/credential.json".into()]);
        assert_eq!(out.status.code(), Some(3));

        let _ = std::fs::remove_dir_all(&fake_home);
    }

    #[test]
    fn normalize_artifact_path_and_remote_classification_handle_uri_queries_and_fragments() {
        assert_eq!(
            normalize_artifact_path("file://localhost/tmp/a+b%20c/report.html#L10?x=1").unwrap(),
            "/tmp/a+b c/report.html"
        );
        assert_eq!(
            normalize_artifact_path("FILE:///tmp/report.html?v=2#L10-L20").unwrap(),
            "/tmp/report.html"
        );
        assert!(normalize_artifact_path("file://evil.example/tmp/report.html").is_err());

        let normalized = normalize_artifact_path("file://localhost/remote/proj/report.html?x=1#L10")
            .unwrap();
        let parsed = parse_remote_artifact_output(
            "__PT_ARTIFACT_META__\t0\t/remote/proj\t/remote/proj/report.html\n<h1>Hello</h1>",
            normalized,
        );
        let (kind, layout, raw_text) =
            sandbox::classify_file(Path::new(&parsed.normalized_path), &parsed.bytes);
        assert_eq!(kind, SandboxContentKind::Html);
        assert_eq!(layout, sandbox::FileLayout::Html);
        assert_eq!(raw_text, None);
        assert_eq!(parsed.project_rel_path.as_deref(), Some("report.html"));
        assert!(!parsed.is_scratch);
    }

    #[tokio::test]
    async fn quit_state_requires_matching_generation_on_ack_and_confirm() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-quit-gen-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("create tempdir");

        let confirm_calls = Arc::new(AtomicUsize::new(0));
        let cc = Arc::clone(&confirm_calls);
        let core = Core::with_options(CoreOptions {
            state_dir_override: Some(tmp.join("state")),
            polytoken_data_dir_override: Some(tmp.join("data")),
            on_confirm_quit: Some(Arc::new(move || {
                cc.fetch_add(1, AtomicOrdering::SeqCst);
            })),
            ..Default::default()
        })
        .await
        .expect("core init");

        // Without an active probe, missing/0/arbitrary ack and confirm are rejected cleanly.
        let seq0 = core.dirty_buffer_sync_seq();
        let ack_none = core.rpc(serde_json::json!({ "type": "ack_quit_probe" })).await;
        assert_eq!(ack_none["ok"], serde_json::json!(true));
        assert_eq!(ack_none["data"]["acknowledged"], serde_json::json!(false));
        assert_eq!(core.dirty_buffer_sync_seq(), seq0);

        let ack_zero = core
            .rpc(serde_json::json!({ "type": "ack_quit_probe", "probe_gen": 0 }))
            .await;
        assert_eq!(ack_zero["data"]["acknowledged"], serde_json::json!(false));
        assert_eq!(core.dirty_buffer_sync_seq(), seq0);

        let confirm_none = core.rpc(serde_json::json!({ "type": "confirm_quit" })).await;
        assert_eq!(confirm_none["ok"], serde_json::json!(false));
        assert_eq!(confirm_none["error"]["code"], serde_json::json!("quit_cancelled"));

        // Start probe 1, then cancel it; start probe 2.
        let QuitProbeStart::Started { probe_gen: gen1, .. } = core.begin_quit_probe() else {
            panic!("expected Started for probe 1");
        };
        assert_eq!(gen1, 1);
        assert!(core.cancel_quit_probe(gen1));
        let QuitProbeStart::Started { probe_gen: gen2, sync_seq_before: seq_before_2 } =
            core.begin_quit_probe()
        else {
            panic!("expected Started for probe 2");
        };
        assert!(gen2 > gen1);

        // Stale ack (gen1, 0, omitted) must NOT acknowledge or advance sync_seq for gen2.
        for bad_req in [
            serde_json::json!({ "type": "ack_quit_probe", "probe_gen": gen1 }),
            serde_json::json!({ "type": "ack_quit_probe", "probe_gen": 0 }),
            serde_json::json!({ "type": "ack_quit_probe" }),
        ] {
            let res = core.rpc(bad_req).await;
            assert_eq!(res["data"]["acknowledged"], serde_json::json!(false));
            assert_eq!(core.dirty_buffer_sync_seq(), seq_before_2);
        }

        // Stale confirm (gen1, 0, omitted) must be rejected without setting is_quitting.
        for bad_req in [
            serde_json::json!({ "type": "confirm_quit", "probe_gen": gen1 }),
            serde_json::json!({ "type": "confirm_quit", "probe_gen": 0 }),
            serde_json::json!({ "type": "confirm_quit" }),
        ] {
            let res = core.rpc(bad_req).await;
            assert_eq!(res["ok"], serde_json::json!(false));
            assert_eq!(res["error"]["code"], serde_json::json!("quit_cancelled"));
            assert!(!core.is_quitting());
            assert_eq!(confirm_calls.load(AtomicOrdering::SeqCst), 0);
        }

        // Matching gen2 ack succeeds and advances sync_seq.
        let ack_ok = core
            .rpc(serde_json::json!({ "type": "ack_quit_probe", "probe_gen": gen2 }))
            .await;
        assert_eq!(ack_ok["data"]["acknowledged"], serde_json::json!(true));
        assert_eq!(ack_ok["data"]["probe_gen"], serde_json::json!(gen2));
        assert!(core.dirty_buffer_sync_seq() > seq_before_2);

        // Matching gen2 confirm succeeds and atomically sets is_quitting.
        let confirm_ok = core
            .rpc(serde_json::json!({ "type": "confirm_quit", "probe_gen": gen2 }))
            .await;
        assert_eq!(confirm_ok["ok"], serde_json::json!(true));
        assert!(core.is_quitting());
        assert_eq!(confirm_calls.load(AtomicOrdering::SeqCst), 1);

        // Duplicate confirm after quitting is rejected.
        let dup = core
            .rpc(serde_json::json!({ "type": "confirm_quit", "probe_gen": gen2 }))
            .await;
        assert_eq!(dup["ok"], serde_json::json!(false));
        assert_eq!(confirm_calls.load(AtomicOrdering::SeqCst), 1);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn quit_state_coalesces_probes_and_fallback_dialogs_and_commits_atomically() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-quit-coalesce-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("create tempdir");

        let core = Core::with_options(CoreOptions {
            state_dir_override: Some(tmp.join("state")),
            polytoken_data_dir_override: Some(tmp.join("data")),
            ..Default::default()
        })
        .await
        .expect("core init");

        // 1. Concurrent unacked begin_quit_probe coalesces without superseding gen1.
        let QuitProbeStart::Started { probe_gen: gen1, sync_seq_before: seq1 } =
            core.begin_quit_probe()
        else {
            panic!("expected Started");
        };
        assert_eq!(
            core.begin_quit_probe(),
            QuitProbeStart::Coalesced { probe_gen: gen1 }
        );
        assert_eq!(core.quit_probe_gen(), gen1);

        // 2. Fallback dialog open coalesces overlapping fallback entries and begin_quit_probe.
        assert_eq!(core.try_enter_quit_fallback_dialog(gen1, seq1), Some(0));
        assert!(core.is_fallback_dialog_open());
        assert_eq!(core.try_enter_quit_fallback_dialog(gen1, seq1), None);
        assert_eq!(
            core.begin_quit_probe(),
            QuitProbeStart::Coalesced { probe_gen: gen1 }
        );

        // Cancel fallback dialog releases fallback_dialog_open and retires gen1.
        let outcome = core.resolve_quit_fallback_choice(
            gen1,
            seq1,
            QuitFallbackChoice::Cancel,
            std::time::Instant::now(),
            Duration::from_secs(15),
        );
        assert_eq!(outcome, QuitFallbackOutcome::Cancelled);
        assert!(!core.is_fallback_dialog_open());
        assert!(!core.is_quitting());

        // 3. Repeated Cmd+Q while an acked probe is active reuses the SAME probe_gen
        // so an in-flight confirm_quit(gen2) is NOT cancelled!
        let QuitProbeStart::Started { probe_gen: gen2, .. } = core.begin_quit_probe() else {
            panic!("expected Started for gen2");
        };
        let ack = core
            .rpc(serde_json::json!({ "type": "ack_quit_probe", "probe_gen": gen2 }))
            .await;
        assert_eq!(ack["data"]["acknowledged"], serde_json::json!(true));

        let QuitProbeStart::Started { probe_gen: reused_gen, sync_seq_before: seq_reused } =
            core.begin_quit_probe()
        else {
            panic!("expected Started reusing gen2");
        };
        assert_eq!(reused_gen, gen2);

        // Fallback dialog opens for reused_gen, then confirm_quit(gen2) races and wins
        // atomically; fallback resolution MUST observe is_quitting and return Skipped!
        assert_eq!(
            core.try_enter_quit_fallback_dialog(reused_gen, seq_reused),
            Some(0)
        );
        let confirm = core
            .rpc(serde_json::json!({ "type": "confirm_quit", "probe_gen": gen2 }))
            .await;
        assert_eq!(confirm["ok"], serde_json::json!(true));
        assert!(core.is_quitting());

        let stale_fallback = core.resolve_quit_fallback_choice(
            reused_gen,
            seq_reused,
            QuitFallbackChoice::QuitAnyway,
            std::time::Instant::now(),
            Duration::from_secs(15),
        );
        assert_eq!(stale_fallback, QuitFallbackOutcome::Skipped);
        assert!(!core.is_fallback_dialog_open());
        assert_eq!(core.begin_quit_probe(), QuitProbeStart::AlreadyQuitting);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn dirty_count_update_before_fallback_retires_unacked_probe_without_disturbing_newer_or_acked()
    {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-quit-dirty-retire-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).expect("create tempdir");

        let core = Core::with_options(CoreOptions {
            state_dir_override: Some(tmp.join("state")),
            polytoken_data_dir_override: Some(tmp.join("data")),
            ..Default::default()
        })
        .await
        .expect("core init");

        // 1. Dirty-count update before try_enter_quit_fallback_dialog retires the matching
        // unacknowledged probe so a subsequent begin_quit_probe starts a fresh probe.
        let QuitProbeStart::Started {
            probe_gen: gen1,
            sync_seq_before: seq1,
        } = core.begin_quit_probe()
        else {
            panic!("expected Started for gen1");
        };
        let sync_res = core
            .rpc(serde_json::json!({ "type": "set_dirty_buffer_count", "count": 1 }))
            .await;
        assert_eq!(sync_res["ok"], serde_json::json!(true));
        assert_eq!(core.try_enter_quit_fallback_dialog(gen1, seq1), None);

        let QuitProbeStart::Started {
            probe_gen: gen2,
            sync_seq_before: seq2,
        } = core.begin_quit_probe()
        else {
            panic!("expected Started for gen2 instead of permanent Coalesced");
        };
        assert!(gen2 > gen1, "fresh probe must advance generation");

        // 2. Dirty-count update while fallback dialog is open causes resolve_quit_fallback_choice
        // to skip and retire the matching unacknowledged probe so the next quit starts fresh.
        assert_eq!(core.try_enter_quit_fallback_dialog(gen2, seq2), Some(1));
        let sync_res2 = core
            .rpc(serde_json::json!({ "type": "set_dirty_buffer_count", "count": 2 }))
            .await;
        assert_eq!(sync_res2["ok"], serde_json::json!(true));
        let outcome = core.resolve_quit_fallback_choice(
            gen2,
            seq2,
            QuitFallbackChoice::QuitAnyway,
            std::time::Instant::now(),
            Duration::from_secs(15),
        );
        assert_eq!(outcome, QuitFallbackOutcome::Skipped);
        assert!(!core.is_fallback_dialog_open());
        assert!(!core.is_quitting());

        let QuitProbeStart::Started {
            probe_gen: gen3,
            sync_seq_before: seq3,
        } = core.begin_quit_probe()
        else {
            panic!("expected Started for gen3 after resolve_quit_fallback_choice retired gen2");
        };
        assert!(gen3 > gen2);

        // 3. A stale (gen1, seq1) fallback call must NOT disturb the newer unacked probe gen3.
        assert_eq!(core.try_enter_quit_fallback_dialog(gen1, seq1), None);
        assert_eq!(
            core.begin_quit_probe(),
            QuitProbeStart::Coalesced { probe_gen: gen3 }
        );

        // 4. An acknowledged probe must NOT be disturbed by a stale fallback check after a
        // dirty-count update, nor should a re-armed probe with a newer sync_seq_before.
        let ack = core
            .rpc(serde_json::json!({ "type": "ack_quit_probe", "probe_gen": gen3 }))
            .await;
        assert_eq!(ack["data"]["acknowledged"], serde_json::json!(true));
        let sync_res3 = core
            .rpc(serde_json::json!({ "type": "set_dirty_buffer_count", "count": 0 }))
            .await;
        assert_eq!(sync_res3["ok"], serde_json::json!(true));
        assert_eq!(core.try_enter_quit_fallback_dialog(gen3, seq3), None);

        // Re-arming the acked gen3 reuses gen3 with a newer sync_seq_before.
        let QuitProbeStart::Started {
            probe_gen: reused_gen3,
            sync_seq_before: seq3_rearmed,
        } = core.begin_quit_probe()
        else {
            panic!("expected acked gen3 to remain active and re-arm");
        };
        assert_eq!(reused_gen3, gen3);
        assert!(seq3_rearmed > seq3);

        // A stale timer for (gen3, seq3) must NOT retire the re-armed (gen3, seq3_rearmed).
        assert_eq!(core.try_enter_quit_fallback_dialog(gen3, seq3), None);
        assert_eq!(
            core.begin_quit_probe(),
            QuitProbeStart::Coalesced { probe_gen: gen3 }
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn subscribe_then_unsubscribe_during_baseline_does_not_install_or_emit_stale_events() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-sub-gen-unsub-{}",
            uuid::Uuid::new_v4()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simgenunsub")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Unsub race"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let session_key = "local:0simgenunsub";
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<u64>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
        let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));

        *core
            .inner
            .test_subscribe_after_baseline
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str, gen: u64| {
            let entered_tx = Arc::clone(&entered_tx);
            let release_rx = Arc::clone(&release_rx);
            Box::pin(async move {
                if let Some(tx) = entered_tx.lock().expect("entered lock").take() {
                    let _ = tx.send(gen);
                }
                if let Some(rx) = release_rx.lock().await.take() {
                    let _ = rx.await;
                }
            })
        }));

        let mut events = core.subscribe();
        let core_for_sub = Arc::clone(&core);
        let sub_task = tokio::spawn(async move {
            core_for_sub
                .rpc(json!({
                    "type": "subscribe_session",
                    "session_key": session_key,
                }))
                .await
        });

        // Wait until baseline load has finished and startup is paused before commit/emit.
        let started_gen = tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("timed out waiting for subscribe startup hook")
            .expect("hook sender dropped");
        assert!(started_gen >= 1);

        // Unsubscribe while startup is still in flight.
        let unsub_res = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(unsub_res["ok"], json!(true));

        // Resume the in-flight subscribe attempt and verify it is rejected cleanly.
        let _ = release_tx.send(());
        let sub_res = tokio::time::timeout(Duration::from_secs(5), sub_task)
            .await
            .expect("timed out waiting for subscribe task")
            .expect("subscribe task join");
        assert_eq!(sub_res["ok"], json!(false));
        assert_eq!(sub_res["error"]["code"], json!("subscription_cancelled"));

        // No active subscription should be installed.
        assert_eq!(
            core.inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .active_generation(session_key),
            None
        );

        // No stale baseline or session events may have been emitted for this session.
        while let Ok(ev) = events.try_recv() {
            assert_ne!(
                ev.get("session_key").and_then(Value::as_str),
                Some(session_key),
                "unexpected stale session event emitted after unsubscribe: {ev}"
            );
        }

        // Unsubscribe / drop Core before shutting down the simulator so the active SSE
        // streams from subscribe #2 close before SimDaemon's graceful shutdown waits.
        let unsub = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(unsub["ok"], json!(true));
        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn overlapping_subscribes_only_latest_generation_remains_active() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-sub-gen-overlap-{}",
            uuid::Uuid::new_v4()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simgenover")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Overlap race"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let session_key = "local:0simgenover";
        let (first_entered_tx, first_entered_rx) = tokio::sync::oneshot::channel::<u64>();
        let (first_release_tx, first_release_rx) = tokio::sync::oneshot::channel::<()>();
        let call_count = Arc::new(AtomicUsize::new(0));
        let first_entered_tx = Arc::new(StdMutex::new(Some(first_entered_tx)));
        let first_release_rx = Arc::new(AsyncMutex::new(Some(first_release_rx)));

        *core
            .inner
            .test_subscribe_after_baseline
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str, gen: u64| {
            let idx = call_count.fetch_add(1, AtomicOrdering::SeqCst);
            let first_entered_tx = Arc::clone(&first_entered_tx);
            let first_release_rx = Arc::clone(&first_release_rx);
            Box::pin(async move {
                if idx == 0 {
                    if let Some(tx) = first_entered_tx.lock().expect("entered lock").take() {
                        let _ = tx.send(gen);
                    }
                    if let Some(rx) = first_release_rx.lock().await.take() {
                        let _ = rx.await;
                    }
                }
            })
        }));

        let mut events = core.subscribe();
        let core_for_first = Arc::clone(&core);
        let first_task = tokio::spawn(async move {
            core_for_first
                .rpc(json!({
                    "type": "subscribe_session",
                    "session_key": session_key,
                }))
                .await
        });

        let gen1 = tokio::time::timeout(Duration::from_secs(5), first_entered_rx)
            .await
            .expect("timed out waiting for subscribe #1 hook")
            .expect("first_entered_tx dropped");

        // Overlapping subscribe #2 starts and finishes while #1 is still paused.
        let second_res = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(second_res["ok"], json!(true), "subscribe #2 failed: {second_res}");

        let gen2 = core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(session_key)
            .expect("subscribe #2 must be installed");
        assert!(gen2 > gen1, "expected gen2 ({gen2}) > gen1 ({gen1})");

        // Drain #2's baseline events before releasing #1.
        let mut saw_snapshot_from_2 = false;
        while let Ok(ev) = events.try_recv() {
            if ev.get("type").and_then(Value::as_str) == Some("session_snapshot_replaced")
                && ev.get("session_key").and_then(Value::as_str) == Some(session_key)
            {
                saw_snapshot_from_2 = true;
            }
        }
        assert!(saw_snapshot_from_2, "expected baseline snapshot from subscribe #2");

        // Now allow #1 to finish AFTER #2.
        let _ = first_release_tx.send(());
        let first_res = tokio::time::timeout(Duration::from_secs(5), first_task)
            .await
            .expect("timed out waiting for subscribe #1")
            .expect("first task join");
        assert_eq!(first_res["ok"], json!(false));
        assert_eq!(first_res["error"]["code"], json!("subscription_cancelled"));

        // #2 must still be the sole active generation, and #1 must not have emitted a stale snapshot.
        assert_eq!(
            core.inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .active_generation(session_key),
            Some(gen2)
        );
        while let Ok(ev) = events.try_recv() {
            assert_ne!(
                ev.get("type").and_then(Value::as_str),
                Some("session_snapshot_replaced"),
                "stale subscribe #1 emitted a snapshot after #2 was active: {ev}"
            );
        }

        // Unsubscribe / drop Core before shutting down the simulator so the active SSE
        // streams from subscribe #2 close before SimDaemon's graceful shutdown waits.
        let unsub = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(unsub["ok"], json!(true));
        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn local_discovery_read_and_metadata_errors_preserve_working_set_membership() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-local-discovery-preserve-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let s1_dir = sessions_v1.join("sess-preserve-1");
        let s2_dir = sessions_v1.join("sess-remove-2");
        std::fs::create_dir_all(&state_dir).expect("create state dir");
        std::fs::create_dir_all(&s1_dir).expect("create s1 dir");
        std::fs::create_dir_all(&s2_dir).expect("create s2 dir");

        let s1_json = r#"{"session_id":"sess-preserve-1","project_path":"/tmp/p1","title":"Preserve"}"#;
        let s2_json = r#"{"session_id":"sess-remove-2","project_path":"/tmp/p2","title":"Remove"}"#;
        std::fs::write(s1_dir.join("session.json"), s1_json).expect("write s1");
        std::fs::write(s2_dir.join("session.json"), s2_json).expect("write s2");

        // Pre-seed both sessions in persistent sidebar membership so Core tracks them.
        {
            let mut membership =
                SidebarMembershipStore::load(&state_dir).expect("load membership");
            membership
                .admit_working("local:sess-preserve-1")
                .expect("admit s1");
            membership
                .admit_working("local:sess-remove-2")
                .expect("admit s2");
        }

        let core = Core::with_options(CoreOptions {
            state_dir_override: Some(state_dir.clone()),
            polytoken_data_dir_override: Some(data_dir.clone()),
            polytoken_config_dir_override: Some(tmp.join("config")),
            ..CoreOptions::default()
        })
        .await
        .expect("create core");

        {
            let fleet = core.inner.fleet.lock().await;
            assert!(fleet.sessions.contains_key("local:sess-preserve-1"));
            assert!(fleet.sessions.contains_key("local:sess-remove-2"));
        }

        // 1. Corrupt s1's session.json (simulating a transient metadata read/parse failure)
        //    and delete s2's directory (genuinely absent).
        std::fs::write(s1_dir.join("session.json"), "{corrupt-json").expect("corrupt s1");
        std::fs::remove_dir_all(&s2_dir).expect("remove s2");

        refresh_local_fleet(&core.inner, false)
            .await
            .expect("refresh after metadata error");

        {
            let fleet = core.inner.fleet.lock().await;
            assert!(
                fleet.sessions.contains_key("local:sess-preserve-1"),
                "unreadable session must remain in fleet.sessions"
            );
            assert!(
                !fleet.sessions.contains_key("local:sess-remove-2"),
                "genuinely absent session should still be removed on complete scan"
            );
        }
        let persisted = SidebarMembershipStore::load(&state_dir).expect("reload membership");
        assert!(
            persisted.snapshot().working_set.contains("local:sess-preserve-1"),
            "working-set membership must be preserved on metadata error"
        );
        assert!(
            !persisted.snapshot().working_set.contains("local:sess-remove-2"),
            "confirmed-absent session should be pruned from working-set membership"
        );

        // 2. Restore s1's metadata, then make sessions-v1 unreadable on Unix;
        //    enumeration failure must also preserve s1's working-set membership.
        std::fs::write(s1_dir.join("session.json"), s1_json).expect("restore s1");
        refresh_local_fleet(&core.inner, false)
            .await
            .expect("refresh after restore");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&sessions_v1, std::fs::Permissions::from_mode(0o000))
                .expect("chmod 000 sessions-v1");
            refresh_local_fleet(&core.inner, false)
                .await
                .expect("refresh with unreadable sessions-v1");
            {
                let fleet = core.inner.fleet.lock().await;
                assert!(
                    fleet.sessions.contains_key("local:sess-preserve-1"),
                    "failed read_dir must preserve fleet.sessions"
                );
            }
            let persisted = SidebarMembershipStore::load(&state_dir).expect("reload membership");
            assert!(
                persisted.snapshot().working_set.contains("local:sess-preserve-1"),
                "failed read_dir must preserve working-set membership"
            );
            std::fs::set_permissions(&sessions_v1, std::fs::Permissions::from_mode(0o755))
                .expect("restore sessions-v1 perms");
        }

        drop(core);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn archive_completion_cannot_overwrite_interleaved_undo_and_surfaces_persist_error() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-archive-undo-race-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        std::fs::create_dir_all(&state_dir).expect("create state dir");
        std::fs::create_dir_all(&data_dir).expect("create data dir");

        let core = Core::with_options(CoreOptions {
            state_dir_override: Some(state_dir.clone()),
            polytoken_data_dir_override: Some(data_dir.clone()),
            polytoken_config_dir_override: Some(tmp.join("config")),
            ..CoreOptions::default()
        })
        .await
        .expect("create core");

        let session_key = "local:sess-race-1";
        let undo_token = "undo-token-race-1";
        let archived_at_ms = now_ms();
        let entry = ArchivedSessionEntry {
            undo_token: undo_token.to_string(),
            session_key: session_key.to_string(),
            host_id: "local".to_string(),
            session_id: "sess-race-1".to_string(),
            project_path: "/tmp/proj".to_string(),
            project_name: "proj".to_string(),
            title: "Race Session".to_string(),
            archived_at_ms,
            stop_outcome: ArchiveStopOutcome::Stopping,
            stop_detail: None,
        };
        let runtime = runtime_from_archived(&entry);

        // Stage a stopping archive entry (as archive_session does before spawning termination).
        {
            let mut fleet = core.inner.fleet.lock().await;
            fleet.remove_session_and_archive(
                session_key,
                entry.clone(),
                undo_token.to_string(),
                runtime.clone(),
                true,
            );
        }

        // Hold fleet lock while starting both undo and archive completion so they race
        // directly at the lock boundary, with Undo winning first.
        let inner_for_undo = Arc::clone(&core.inner);
        let inner_for_complete = Arc::clone(&core.inner);
        let undo_res = undo_archive_session(&inner_for_undo, undo_token)
            .await
            .expect("undo should succeed");
        assert_eq!(undo_res.restored_session.session_key, session_key);

        let committed = commit_archived_stopped(
            &inner_for_complete,
            session_key,
            undo_token,
            Some("pid:123".to_string()),
            archived_at_ms,
        )
        .await
        .expect("stale archive completion after undo should return Ok(false)");
        assert!(
            !committed,
            "archive completion must see invalidated undo_token and skip record_archived"
        );

        let persisted = SidebarMembershipStore::load(&state_dir).expect("reload membership");
        assert!(
            persisted.snapshot().working_set.contains(session_key),
            "undone session must stay in persistent working_set"
        );
        assert!(
            !persisted.snapshot().archived.contains_key(session_key),
            "stale archive completion must not overwrite undo with archived entry"
        );

        // Now verify that when commit_archived_stopped DOES win but membership persistence fails,
        // the error is surfaced via both the return value and entry.stop_detail.
        let undo_token_2 = "undo-token-err-2";
        let entry_2 = ArchivedSessionEntry {
            undo_token: undo_token_2.to_string(),
            ..entry
        };
        {
            let mut fleet = core.inner.fleet.lock().await;
            fleet.remove_session_and_archive(
                session_key,
                entry_2,
                undo_token_2.to_string(),
                runtime,
                true,
            );
        }
        let membership_path = state_dir.join("sidebar-membership.json");
        let _ = std::fs::remove_file(&membership_path);
        std::fs::create_dir(&membership_path).expect("block sidebar-membership.json");

        let persist_err = commit_archived_stopped(
            &core.inner,
            session_key,
            undo_token_2,
            Some("pid:123".to_string()),
            archived_at_ms,
        )
        .await
        .expect_err("commit_archived_stopped must surface record_archived persistence error");
        assert!(
            persist_err.contains("failed to persist sidebar archive membership"),
            "unexpected error detail: {persist_err}"
        );
        {
            let fleet = core.inner.fleet.lock().await;
            let archived_entry = fleet
                .archived_recent
                .iter()
                .find(|e| e.undo_token == undo_token_2)
                .expect("archived entry still present");
            assert_eq!(archived_entry.stop_outcome, ArchiveStopOutcome::Stopped);
            assert!(
                archived_entry
                    .stop_detail
                    .as_deref()
                    .is_some_and(|d| d.contains("failed to persist sidebar archive membership")),
                "stop_detail must surface persistence error: {:?}",
                archived_entry.stop_detail
            );
        }

        let _ = std::fs::remove_dir(&membership_path);
        drop(core);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn aborting_start_live_subscription_mid_baseline_cleans_up_starting_slot() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-sub-abort-guard-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simabort")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Abort mid-baseline"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let session_key = "local:0simabort";
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<u64>();
        let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
        *core
            .inner
            .test_subscribe_after_baseline
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str, gen: u64| {
            let entered_tx = Arc::clone(&entered_tx);
            Box::pin(async move {
                if let Some(tx) = entered_tx.lock().expect("entered lock").take() {
                    let _ = tx.send(gen);
                }
                std::future::pending::<()>().await;
            })
        }));

        let core_for_sub = Arc::clone(&core);
        let sub_task = tokio::spawn(async move {
            core_for_sub
                .rpc(json!({
                    "type": "subscribe_session",
                    "session_key": session_key,
                }))
                .await
        });

        let started_gen = tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("timed out waiting for baseline hook")
            .expect("entered_tx dropped");
        assert!(started_gen >= 1);
        assert!(
            core.inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .has_starting_slot(session_key),
            "expected Starting slot while subscribe is in flight"
        );

        // Abort the RPC future mid-baseline (simulating a dropped WebSocket RPC).
        sub_task.abort();
        let join_err = sub_task
            .await
            .expect_err("aborted subscribe task should return JoinError");
        assert!(join_err.is_cancelled());

        // SubscriptionStartGuard::drop must immediately release the Starting slot.
        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert!(
                !subs.has_starting_slot(session_key),
                "Starting slot must be cleaned up when start_live_subscription is aborted"
            );
            assert!(
                !subs.subscribed_or_starting_keys().contains(session_key),
                "aborted startup must not suppress background polling"
            );
            assert_eq!(subs.active_generation(session_key), None);
        }

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn registering_session_during_inflight_discovery_scan_preserves_membership_and_subscription() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-scan-register-race-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir.clone()),
                polytoken_data_dir_override: Some(data_dir.clone()),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let (scan_entered_tx, scan_entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (scan_release_tx, scan_release_rx) = tokio::sync::oneshot::channel::<()>();
        let scan_entered_tx = Arc::new(StdMutex::new(Some(scan_entered_tx)));
        let scan_release_rx = Arc::new(AsyncMutex::new(Some(scan_release_rx)));
        *core
            .inner
            .test_after_local_discovery_scan
            .lock()
            .expect("hook lock") = Some(Arc::new(move || {
            let scan_entered_tx = Arc::clone(&scan_entered_tx);
            let scan_release_rx = Arc::clone(&scan_release_rx);
            Box::pin(async move {
                if let Some(tx) = scan_entered_tx.lock().expect("entered lock").take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = scan_release_rx.lock().await.take() {
                    let _ = rx.await;
                }
            })
        }));

        // Start a local discovery scan that sees an empty sessions-v1 directory.
        let inner_for_scan = Arc::clone(&core.inner);
        let scan_task =
            tokio::spawn(async move { refresh_local_fleet(&inner_for_scan, false).await });

        tokio::time::timeout(Duration::from_secs(5), scan_entered_rx)
            .await
            .expect("timed out waiting for local discovery scan hook")
            .expect("scan_entered_tx dropped");

        // While the scan is paused before commit, launch, register, and subscribe to a new session.
        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simscanrace")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Registered during scan"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let session_key = "local:0simscanrace";
        let discovered = core
            .inner
            .local
            .discover_active_and_tracked_report(&HashSet::from(["0simscanrace".to_string()]))
            .await
            .expect("discover new session")
            .sessions
            .into_iter()
            .find(|s| s.session_key() == session_key)
            .expect("new session present");
        register_session(&core.inner, runtime_from_local(discovered))
            .await
            .expect("register new session");

        let sub_res = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(sub_res["ok"], json!(true), "subscribe failed: {sub_res}");
        let active_gen = core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(session_key)
            .expect("subscription must be active");

        // Clear the hook so future background ticks don't hit it, then release the paused scan.
        *core
            .inner
            .test_after_local_discovery_scan
            .lock()
            .expect("hook lock") = None;
        let _ = scan_release_tx.send(());
        tokio::time::timeout(Duration::from_secs(5), scan_task)
            .await
            .expect("timed out waiting for scan task")
            .expect("scan task join")
            .expect("refresh_local_fleet ok");

        // The newly registered session must still exist with its subscription & membership intact.
        {
            let fleet = core.inner.fleet.lock().await;
            assert!(
                fleet.sessions.contains_key(session_key),
                "session registered during in-flight scan must not be deleted"
            );
        }
        assert_eq!(
            core.inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .active_generation(session_key),
            Some(active_gen),
            "subscription of session registered during scan must remain active"
        );
        let persisted = SidebarMembershipStore::load(&state_dir).expect("reload membership");
        assert!(
            persisted.snapshot().working_set.contains(session_key),
            "working-set membership must be preserved"
        );

        let _ = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
            }))
            .await;
        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn save_preferences_validates_ssh_hosts_before_persist_and_tears_down_last_removed_host() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-save-prefs-ssh-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        std::fs::create_dir_all(&state_dir).expect("state_dir");
        std::fs::create_dir_all(&data_dir).expect("data_dir");

        let mock_ssh = Arc::new(MockSshRunner::new());
        mock_ssh.add_session(
            "devbox",
            MockRemoteSession::new("0simrem1", "/remote/repo", 4123, "tok-rem1"),
        );

        let core = Core::with_ssh_runner(
            CoreOptions {
                state_dir_override: Some(state_dir.clone()),
                polytoken_data_dir_override: Some(data_dir),
                ..CoreOptions::default()
            },
            mock_ssh,
        )
        .await
        .expect("core");

        // 1. Save a valid SSH host (with surrounding whitespace to verify normalization).
        let ok = core
            .rpc(json!({
                "type": "save_preferences",
                "preferences": {
                    "ssh_hosts": [{ "alias": " devbox " }]
                }
            }))
            .await;
        assert_eq!(ok["ok"], json!(true), "save_preferences valid failed: {ok}");
        let remote_key = "ssh:devbox:0simrem1";
        {
            let fleet = core.inner.fleet.lock().await;
            assert!(
                fleet.sessions.contains_key(remote_key),
                "expected remote session to be discovered"
            );
        }

        // 2. SavePreferences with an invalid SSH host must fail and leave disk unchanged.
        let invalid = core
            .rpc(json!({
                "type": "save_preferences",
                "preferences": {
                    "ssh_hosts": [{ "alias": "-oProxyCommand=bad" }]
                }
            }))
            .await;
        assert_eq!(invalid["ok"], json!(false));
        assert_eq!(invalid["error"]["code"], json!("invalid_argument"));

        let reloaded_store = AsyncClientStore::load(state_dir.clone())
            .await
            .expect("reload store");
        let persisted_aliases: Vec<String> = reloaded_store
            .ssh_hosts()
            .into_iter()
            .map(|h| h.alias)
            .collect();
        assert_eq!(
            persisted_aliases,
            vec!["devbox".to_string()],
            "invalid SavePreferences must not overwrite persisted ssh_hosts on disk"
        );

        // 3. Install a dummy active subscription slot for the remote session, then remove the
        //    last SSH host via SavePreferences and verify session, subscription, and host teardown.
        {
            let dummy_client = Arc::new(DaemonClient::new(
                "http://127.0.0.1:1".to_string(),
                ZeroizingToken::from("tok".to_string()),
            ));
            let subscriber = SessionSubscriber::new(
                dummy_client,
                SessionMetadata {
                    session_key: remote_key.to_string(),
                    host_id: "ssh:devbox".to_string(),
                    remote_host_label: Some("devbox".to_string()),
                    session_id: "0simrem1".to_string(),
                    project_path: "/remote/repo".to_string(),
                    project_name: "repo".to_string(),
                    started_at: None,
                    last_active_at_ms: None,
                    last_user_prompt_at_ms: None,
                    harness_type: None,
                    lifecycle: SessionLifecycleState::Live,
                },
            );
            let dummy_task = tokio::spawn(std::future::pending::<()>());
            let mut subs = core.inner.subscriptions.lock().expect("subs lock");
            let (gen, _) = subs.claim_start(remote_key);
            assert!(
                subs.commit_active(
                    remote_key,
                    gen,
                    SubscriptionEntry {
                        subscriber,
                        control: None,
                        task: dummy_task,
                    },
                )
                .is_ok(),
                "commit dummy active subscription"
            );
        }

        let removed = core
            .rpc(json!({
                "type": "save_preferences",
                "preferences": {
                    "ssh_hosts": []
                }
            }))
            .await;
        assert_eq!(
            removed["ok"],
            json!(true),
            "removing last SSH host failed: {removed}"
        );

        {
            let fleet = core.inner.fleet.lock().await;
            assert!(
                !fleet.sessions.contains_key(remote_key),
                "removing the last SSH host must remove its remote session from fleet"
            );
            assert_eq!(
                fleet.hosts.len(),
                1,
                "fleet.hosts must only contain local host after removing last SSH host"
            );
            assert_eq!(fleet.hosts[0].host_id, "local");
        }
        assert_eq!(
            core.inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .active_generation(remote_key),
            None,
            "removing the last SSH host must tear down its remote subscription"
        );

        drop(core);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn transport_error_on_still_live_session_returns_retryable_error_not_stopped_snapshot() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-transport-still-live-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simliveerr")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Still live transport error"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Core::with_options(CoreOptions {
            app_mode: AppMode::Desktop,
            state_dir_override: Some(state_dir),
            polytoken_data_dir_override: Some(data_dir),
            polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
            ..CoreOptions::default()
        })
        .await
        .expect("create core");

        let session_key = "local:0simliveerr";

        // Allocate an ephemeral port and immediately close it so connecting produces an
        // immediate Transport error while the real SimDaemon remains live on disk.
        let closed_port = {
            let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind");
            listener.local_addr().expect("addr").port()
        };
        {
            let mut fleet = core.inner.fleet.lock().await;
            let rt = fleet
                .sessions
                .get_mut(session_key)
                .expect("session present");
            rt.record
                .as_mut()
                .expect("record present")
                .port = Some(closed_port);
        }

        // SubscribeSession hits transport_error, refreshes discovery (which confirms the real
        // daemon is still Live), and must return the retryable transport error rather than
        // downgrading to a hydrated stopped snapshot.
        let res = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(
            res["ok"],
            json!(false),
            "still-live session must return error instead of stopped snapshot: {res}"
        );
        assert_eq!(res["error"]["code"], json!("transport_error"));
        assert_eq!(res["error"]["retryable"], json!(true));

        // Now shut down the simulator and point fleet to the closed port again: discovery now
        // confirms Stopped, so SubscribeSession should fall back to a hydrated stopped snapshot.
        handle.shutdown().await;
        {
            let mut fleet = core.inner.fleet.lock().await;
            let rt = fleet
                .sessions
                .get_mut(session_key)
                .expect("session present");
            rt.summary.lifecycle = SessionLifecycleState::Live;
            rt.record
                .as_mut()
                .expect("record present")
                .port = Some(closed_port);
        }
        let stopped_res = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(
            stopped_res["ok"],
            json!(true),
            "confirmed-stopped session should hydrate stopped snapshot: {stopped_res}"
        );
        assert_eq!(stopped_res["data"]["daemon_epoch"], json!("stopped"));

        drop(core);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn dropping_archive_session_rpc_after_fleet_commit_still_completes_termination() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-archive-drop-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simarchdrop")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Archive RPC drop"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let session_key = "local:0simarchdrop";
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
        let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
        *core
            .inner
            .test_archive_before_post_commit
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str| {
            let entered_tx = Arc::clone(&entered_tx);
            let release_rx = Arc::clone(&release_rx);
            Box::pin(async move {
                if let Some(tx) = entered_tx.lock().expect("entered lock").take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().await.take() {
                    let _ = rx.await;
                }
            })
        }));

        let core_for_rpc = Arc::clone(&core);
        let rpc_task = tokio::spawn(async move {
            core_for_rpc
                .rpc(json!({
                    "type": "archive_session",
                    "session_key": session_key,
                    "confirmed_active_work": true,
                }))
                .await
        });

        // Wait until fleet commit has happened and the core-owned post-commit task is running.
        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("timed out waiting for archive post-commit hook")
            .expect("entered_tx dropped");

        // Drop/abort the RPC future (simulating WebSocket disconnect) while post-commit is paused.
        rpc_task.abort();
        let join_err = rpc_task
            .await
            .expect_err("aborted archive RPC task should return JoinError");
        assert!(join_err.is_cancelled());

        // Release the core-owned post-commit task and verify termination still runs to completion.
        let _ = release_tx.send(());

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let done = {
                let fleet = core.inner.fleet.lock().await;
                !fleet.stopping_sessions.contains_key(session_key)
                    && fleet.archived_recent.iter().any(|entry| {
                        entry.session_key == session_key
                            && entry.stop_outcome == ArchiveStopOutcome::Stopped
                    })
            };
            if done {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "session remained stranded in Stopping after archive RPC future was dropped"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn cancelling_subscribe_after_commit_active_cleans_up_and_resubscribe_receives_live_events() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-sub-commit-cancel-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simsubcancel")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Initial Title"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let session_key = "local:0simsubcancel";
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<u64>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
        let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
        *core
            .inner
            .test_subscribe_after_commit
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str, gen: u64| {
            let entered_tx = Arc::clone(&entered_tx);
            let release_rx = Arc::clone(&release_rx);
            Box::pin(async move {
                if let Some(tx) = entered_tx.lock().expect("entered lock").take() {
                    let _ = tx.send(gen);
                }
                if let Some(rx) = release_rx.lock().await.take() {
                    let _ = rx.await;
                }
            })
        }));

        let core_for_rpc = Arc::clone(&core);
        let first_task = tokio::spawn(async move {
            core_for_rpc
                .rpc(json!({
                    "type": "subscribe_session",
                    "session_key": session_key,
                }))
                .await
        });

        let first_gen = tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("timed out waiting for commit_active hook")
            .expect("entered_tx dropped");

        // Confirm the unready Active slot is installed at first_gen before cancellation.
        assert_eq!(
            core.inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .active_generation(session_key),
            Some(first_gen)
        );

        // Cancel the RPC future after commit_active but before readiness publication.
        first_task.abort();
        let join_err = first_task
            .await
            .expect_err("aborted subscribe RPC should return JoinError");
        assert!(join_err.is_cancelled());
        drop(release_tx);

        // SubscriptionStartGuard must have removed the unready Active generation.
        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert_eq!(subs.active_generation(session_key), None);
            assert!(!subs.has_starting_slot(session_key));
        }

        // Clear the pause hook, listen for broadcast events, and resubscribe cleanly.
        *core
            .inner
            .test_subscribe_after_commit
            .lock()
            .expect("hook lock") = None;
        let mut events_rx = core.subscribe();
        let resub_res = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(resub_res["ok"], json!(true), "resubscribe failed: {resub_res}");

        let second_gen = core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(session_key)
            .expect("second active generation");
        assert!(second_gen > first_gen);

        // Mutate the session title via RPC and verify a live header event arrives on the stream.
        let rename_res = core
            .rpc(json!({
                "type": "set_title",
                "session_key": session_key,
                "title": "Live After Cancel",
            }))
            .await;
        assert_eq!(rename_res["ok"], json!(true), "rename failed: {rename_res}");

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut saw_live_title = false;
        while tokio::time::Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_millis(200), events_rx.recv()).await {
                Ok(Ok(ev)) => {
                    if ev["type"] == json!("session_header_updated")
                        && ev["session_key"] == json!(session_key)
                        && ev["header"]["title"] == json!("Live After Cancel")
                    {
                        saw_live_title = true;
                        break;
                    }
                }
                _ => {}
            }
        }
        assert!(
            saw_live_title,
            "resubscribed session did not receive live session_header_updated event"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn delayed_archive_cleanup_does_not_terminate_restored_session_terminal_or_daemon() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-archive-restore-pty-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simarchrestore")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Archive Restore PTY"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let session_key = "local:0simarchrestore";
        let old_term = core
            .inner
            .pty
            .create(session_key, &project_dir, None, Some(80), Some(24))
            .expect("create initial terminal");

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
        let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
        *core
            .inner
            .test_archive_before_post_commit
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str| {
            let entered_tx = Arc::clone(&entered_tx);
            let release_rx = Arc::clone(&release_rx);
            Box::pin(async move {
                if let Some(tx) = entered_tx.lock().expect("entered lock").take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().await.take() {
                    let _ = rx.await;
                }
            })
        }));

        let core_for_arch = Arc::clone(&core);
        let archive_task = tokio::spawn(async move {
            core_for_arch
                .rpc(json!({
                    "type": "archive_session",
                    "session_key": session_key,
                    "confirmed_active_work": true,
                }))
                .await
        });

        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("timed out waiting for archive post-commit hook")
            .expect("entered_tx dropped");

        // Synchronous PTY fencing must already have removed the pre-archive terminal.
        assert!(
            core.inner.pty.list(session_key).is_empty(),
            "old terminal should be fenced synchronously at archive commit"
        );
        assert!(
            !core
                .inner
                .pty
                .list(session_key)
                .iter()
                .any(|t| t.terminal_id == old_term.terminal_id)
        );

        // Interleave undo_archive_session + new terminal creation while the prior archive
        // post-commit cleanup task is still paused.
        let undo_token = {
            let fleet = core.inner.fleet.lock().await;
            fleet
                .archived_recent
                .iter()
                .find(|entry| entry.session_key == session_key)
                .expect("archived_recent entry present")
                .undo_token
                .clone()
        };
        let undo_res = core
            .rpc(json!({
                "type": "undo_archive_session",
                "undo_token": undo_token,
            }))
            .await;
        assert_eq!(undo_res["ok"], json!(true), "undo failed: {undo_res}");

        let new_term = core
            .inner
            .pty
            .create(session_key, &project_dir, None, Some(80), Some(24))
            .expect("create new terminal after restore");

        // Release the delayed archive cleanup task and let it run to completion.
        let _ = release_tx.send(());
        let archive_res = archive_task.await.expect("archive task join");
        assert_eq!(archive_res["ok"], json!(true));
        tokio::time::sleep(Duration::from_millis(150)).await;

        // The new terminal created after restore must still be alive.
        let live_terms = core.inner.pty.list(session_key);
        assert!(
            live_terms
                .iter()
                .any(|t| t.terminal_id == new_term.terminal_id),
            "delayed archive cleanup terminated restored session's new terminal: {live_terms:?}"
        );

        // The restored session's daemon must NOT have been terminated by the stale archive task.
        let sub_res = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(
            sub_res["ok"],
            json!(true),
            "restored session daemon should still be live and subscribable: {sub_res}"
        );
        assert_ne!(
            sub_res["data"]["daemon_epoch"],
            json!("stopped"),
            "delayed archive cleanup must not terminate restored session daemon"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn mid_scan_register_session_not_overwritten_by_stale_stopped_discovery() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-midscan-register-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        let session_id = "0simmidscanreg";
        let session_dir = sessions_v1.join(session_id);
        std::fs::create_dir_all(&session_dir).expect("session dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        // Seed a stopped session on disk (session.json with no daemon.json).
        std::fs::write(
            session_dir.join("session.json"),
            serde_json::to_vec(&json!({
                "session_id": session_id,
                "cwd": project_dir.to_string_lossy(),
                "title": "Stopped On Disk",
            }))
            .expect("serialize session.json"),
        )
        .expect("write session.json");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let session_key = format!("local:{session_id}");
        // Admit the stopped session into membership working_set so local discovery tracks it,
        // while keeping it absent from fleet.sessions at scan start.
        {
            let mut membership = core.inner.membership.lock().expect("membership lock");
            membership.admit_working(&session_key).expect("admit");
        }
        assert!(
            !core.inner.fleet.lock().await.sessions.contains_key(&session_key),
            "session should be absent from fleet.sessions at scan start"
        );

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
        let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
        *core
            .inner
            .test_after_local_discovery_scan
            .lock()
            .expect("hook lock") = Some(Arc::new(move || {
            let entered_tx = Arc::clone(&entered_tx);
            let release_rx = Arc::clone(&release_rx);
            Box::pin(async move {
                if let Some(tx) = entered_tx.lock().expect("entered lock").take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().await.take() {
                    let _ = rx.await;
                }
            })
        }));

        // Start a local discovery scan that reads the Stopped session from disk, then pauses.
        let inner_scan = Arc::clone(&core.inner);
        let scan_task = tokio::spawn(async move { refresh_local_fleet(&inner_scan, false).await });

        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("timed out waiting for discovery scan hook")
            .expect("entered_tx dropped");

        // Mid-scan: start a live simulator for the same session and register it in fleet.
        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Resumed Mid-Scan"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write live session files");
        let discovered_live = core
            .inner
            .local
            .discover_active_and_tracked(&HashSet::from([session_id.to_string()]))
            .await
            .expect("discover live")
            .into_iter()
            .find(|s| s.session_id() == session_id)
            .expect("live session found");
        let live_port = discovered_live.record.as_ref().and_then(|r| r.port);
        assert!(live_port.is_some(), "live session should have port");
        register_session(&core.inner, runtime_from_local(discovered_live))
            .await
            .expect("register live session mid-scan");

        // Release the older scan carrying the Stopped result and let it commit.
        let _ = release_tx.send(());
        scan_task
            .await
            .expect("scan task join")
            .expect("scan succeeded");

        // The live runtime registered mid-scan must NOT be overwritten by the stale Stopped scan.
        let fleet = core.inner.fleet.lock().await;
        let rt = fleet
            .sessions
            .get(&session_key)
            .expect("session should remain in fleet");
        assert_eq!(rt.summary.lifecycle, SessionLifecycleState::Live);
        assert_eq!(rt.record.as_ref().and_then(|r| r.port), live_port);
        drop(fleet);

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn undo_during_archive_daemon_connect_prevents_stale_termination() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-archive-undo-connect-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simundoconn")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Undo During Connect"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let session_key = "local:0simundoconn";
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
        let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
        *core
            .inner
            .test_archive_before_terminate
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str| {
            let entered_tx = Arc::clone(&entered_tx);
            let release_rx = Arc::clone(&release_rx);
            Box::pin(async move {
                if let Some(tx) = entered_tx.lock().expect("entered lock").take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().await.take() {
                    let _ = rx.await;
                }
            })
        }));

        let archive_res = core
            .rpc(json!({
                "type": "archive_session",
                "session_key": session_key,
                "confirmed_active_work": true,
            }))
            .await;
        assert_eq!(archive_res["ok"], json!(true), "archive failed: {archive_res}");
        let undo_token = archive_res["data"]["archived"]["undo_token"]
            .as_str()
            .expect("undo_token present")
            .to_string();

        // Wait until spawn_archive_terminate has completed connect_runtime and paused right
        // before the irreversible termination transition.
        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("timed out waiting for archive before-terminate hook")
            .expect("entered_tx dropped");

        // Interleave undo_archive_session while termination is paused after daemon connect.
        let undo_res = core
            .rpc(json!({
                "type": "undo_archive_session",
                "undo_token": undo_token,
            }))
            .await;
        assert_eq!(undo_res["ok"], json!(true), "undo failed: {undo_res}");

        // Release spawn_archive_terminate; it must revalidate ownership and abort without
        // terminating the restored session's daemon.
        let _ = release_tx.send(());
        tokio::time::sleep(Duration::from_millis(150)).await;

        let sub_res = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(
            sub_res["ok"],
            json!(true),
            "restored session daemon must remain live and subscribable: {sub_res}"
        );
        assert_ne!(
            sub_res["data"]["daemon_epoch"],
            json!("stopped"),
            "stale archive task must not terminate restored session daemon"
        );

        let rename_res = core
            .rpc(json!({
                "type": "set_title",
                "session_key": session_key,
                "title": "Still Alive After Undo",
            }))
            .await;
        assert_eq!(
            rename_res["ok"],
            json!(true),
            "restored daemon should still accept RPCs: {rename_res}"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn concurrent_register_during_archive_presence_probe_preserves_replacement_runtime_and_terminals()
    {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-archive-probe-race-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        let session_id = "0simproberace";
        let session_key = format!("local:{session_id}");
        let session_dir = sessions_v1.join(session_id);
        std::fs::create_dir_all(&session_dir).expect("session dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");
        std::fs::write(
            session_dir.join("session.json"),
            serde_json::to_string(&json!({
                "session_id": session_id,
                "cwd": project_dir.to_string_lossy(),
                "session_title": "Stopped Before Probe",
            }))
            .expect("session json"),
        )
        .expect("write session.json");

        let mut membership = SidebarMembershipStore::load(&state_dir).expect("load membership");
        membership
            .admit_working(&session_key)
            .expect("admit working");
        drop(membership);

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet
                .sessions
                .get(&session_key)
                .expect("stopped session discovered");
            assert_eq!(rt.summary.lifecycle, SessionLifecycleState::Stopped);
        }

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
        let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
        *core
            .inner
            .test_archive_after_presence_probe
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str| {
            let entered_tx = Arc::clone(&entered_tx);
            let release_rx = Arc::clone(&release_rx);
            Box::pin(async move {
                if let Some(tx) = entered_tx.lock().expect("entered lock").take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().await.take() {
                    let _ = rx.await;
                }
            })
        }));

        let core_for_arch = Arc::clone(&core);
        let key_for_arch = session_key.clone();
        let archive_task = tokio::spawn(async move {
            core_for_arch
                .rpc(json!({
                    "type": "archive_session",
                    "session_key": key_for_arch,
                    "confirmed_active_work": true,
                }))
                .await
        });

        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("timed out waiting for archive presence-probe hook")
            .expect("entered_tx dropped");

        // Concurrently resume/register a live replacement runtime and create a terminal on it.
        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Replacement Live Runtime"),
        )
        .await
        .expect("start replacement simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write replacement session files");
        let discovered_live = core
            .inner
            .local
            .discover_active_and_tracked(&HashSet::from([session_id.to_string()]))
            .await
            .expect("discover replacement live session")
            .into_iter()
            .find(|s| s.session_id() == session_id)
            .expect("replacement live session found");
        let live_port = discovered_live.record.as_ref().and_then(|r| r.port);
        assert!(live_port.is_some(), "replacement live session should have port");
        register_session(&core.inner, runtime_from_local(discovered_live))
            .await
            .expect("register replacement live runtime");

        let replacement_term = core
            .inner
            .pty
            .create(&session_key, &project_dir, None, Some(80), Some(24))
            .expect("create terminal on replacement runtime");

        // Release the stale archive_session request and verify it rejects cleanly.
        let _ = release_tx.send(());
        let archive_res = archive_task.await.expect("archive task join");
        assert_eq!(archive_res["ok"], json!(false), "stale archive should be rejected: {archive_res}");
        assert_eq!(archive_res["error"]["code"], json!("session_changed"));
        assert_eq!(archive_res["error"]["retryable"], json!(true));

        // The replacement runtime must remain in fleet untouched.
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet
                .sessions
                .get(&session_key)
                .expect("replacement runtime must remain in fleet");
            assert_eq!(rt.summary.lifecycle, SessionLifecycleState::Live);
            assert_eq!(rt.record.as_ref().and_then(|r| r.port), live_port);
            assert!(
                fleet.archived_recent.is_empty(),
                "stale archive must not add an archived_recent entry"
            );
        }

        // The replacement terminal must still be alive.
        let live_terms = core.inner.pty.list(&session_key);
        assert!(
            live_terms
                .iter()
                .any(|t| t.terminal_id == replacement_term.terminal_id),
            "stale archive must not fence replacement terminal: {live_terms:?}"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn discovery_daemon_signature_change_reestablishes_subscription_and_delivers_live_events()
    {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-disc-resub-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let session_id = "0simdiscreplace";
        let session_key = format!("local:{session_id}");

        let handle1 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Daemon One"),
        )
        .await
        .expect("start first simulator");
        handle1
            .write_session_files(&sessions_v1)
            .expect("write first session files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let sub_res = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(sub_res["ok"], json!(true), "initial subscribe failed: {sub_res}");
        let first_gen = core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(&session_key)
            .expect("first active generation");

        // Replace the daemon behind the same session_key with a new simulator instance
        // (different port/pid => different daemon_signature) before shutting down handle1
        // so background local discovery cannot observe an intermediate Stopped state.
        let handle2 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Daemon Two"),
        )
        .await
        .expect("start second simulator");
        handle2
            .write_session_files(&sessions_v1)
            .expect("write second session files");

        let mut events_rx = core.subscribe();
        refresh_local_fleet(&core.inner, true)
            .await
            .expect("refresh local fleet");

        // Wait for the replacement subscription to become active at a newer generation.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let second_gen = loop {
            let current = core
                .inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .active_generation(&session_key);
            if let Some(gen) = current {
                if gen > first_gen {
                    break gen;
                }
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "discovery did not re-establish active subscription after daemon signature change"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        };
        assert!(second_gen > first_gen);
        handle1.shutdown().await;

        // Mutate the replacement daemon and verify live events flow through the re-established subscription.
        let rename_res = core
            .rpc(json!({
                "type": "set_title",
                "session_key": session_key,
                "title": "Live From Daemon Two",
            }))
            .await;
        assert_eq!(rename_res["ok"], json!(true), "set_title failed: {rename_res}");

        let event_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut saw_snapshot_replaced = false;
        let mut saw_live_header = false;
        while tokio::time::Instant::now() < event_deadline {
            match tokio::time::timeout(Duration::from_millis(200), events_rx.recv()).await {
                Ok(Ok(ev)) => {
                    if ev["type"] == json!("session_snapshot_replaced")
                        && ev["session_key"] == json!(session_key)
                    {
                        saw_snapshot_replaced = true;
                    }
                    if ev["type"] == json!("session_header_updated")
                        && ev["session_key"] == json!(session_key)
                        && ev["header"]["title"] == json!("Live From Daemon Two")
                    {
                        saw_live_header = true;
                        break;
                    }
                }
                _ => {}
            }
        }
        assert!(
            saw_snapshot_replaced,
            "re-established subscription should emit session_snapshot_replaced"
        );
        assert!(
            saw_live_header,
            "re-established subscription did not deliver live session_header_updated event from new daemon"
        );

        drop(core);
        handle2.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn bootstrap_surfaces_store_recovery_warnings_and_membership_recovery_does_not_resume_sessions() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-store-recovery-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        std::fs::create_dir_all(&state_dir).expect("create state_dir");
        std::fs::create_dir_all(&data_dir).expect("create data_dir");

        // Write malformed client-store.json and malformed sidebar-membership.json; keep session-evidence.json healthy.
        std::fs::write(state_dir.join("client-store.json"), b"{bad json")
            .expect("write corrupt client-store");
        std::fs::write(state_dir.join("sidebar-membership.json"), b"not-json")
            .expect("write corrupt sidebar-membership");
        std::fs::write(state_dir.join("session-evidence.json"), b"{}")
            .expect("write healthy session-evidence");

        let core = Core::with_options(CoreOptions {
            state_dir_override: Some(state_dir.clone()),
            polytoken_data_dir_override: Some(data_dir),
            polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
            ..CoreOptions::default()
        })
        .await
        .expect("Core should recover from corrupt store partitions");

        let resp = core.rpc(json!({ "type": "get_bootstrap" })).await;
        assert_eq!(resp["ok"], json!(true), "get_bootstrap failed: {resp}");
        let warnings = resp["data"]["store_recovery_warnings"]
            .as_array()
            .expect("store_recovery_warnings array");
        assert_eq!(warnings.len(), 2);

        let affected: Vec<&str> = warnings
            .iter()
            .filter_map(|w| w["affected_data"].as_str())
            .collect();
        assert_eq!(affected, vec!["client_store", "sidebar_membership"]);
        for w in warnings {
            let qpath = w["quarantine_path"]
                .as_str()
                .expect("quarantine_path string");
            assert!(
                Path::new(qpath).is_file(),
                "quarantine file should exist at {qpath}"
            );
        }

        // Membership recovery must start empty and must NOT spawn or resume any stopped sessions.
        let sessions = resp["data"]["sessions"].as_array().expect("sessions array");
        assert!(
            sessions.is_empty(),
            "membership recovery must not start or resume stopped sessions"
        );

        drop(core);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn subscription_ownership_records_owner_on_reuse_and_ignores_stale_unsubscribe() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-sub-owner-reuse-{}",
            uuid::Uuid::new_v4()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simownreuse")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Owner reuse"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Core::with_options(CoreOptions {
            app_mode: AppMode::Desktop,
            state_dir_override: Some(state_dir),
            polytoken_data_dir_override: Some(data_dir),
            polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
            ..CoreOptions::default()
        })
        .await
        .expect("create core");

        let boot = core.rpc(json!({ "type": "get_bootstrap" })).await;
        assert_eq!(boot["ok"], json!(true));
        let epoch = boot["data"]["client_epoch"].as_u64().expect("client_epoch");
        let session_key = "local:0simownreuse";

        // Subscribe with (epoch, 1) -> starts active subscription.
        let sub1 = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": epoch,
                "generation": 1,
            }))
            .await;
        assert_eq!(sub1["ok"], json!(true), "sub1 failed: {sub1}");
        let gen1 = core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(session_key)
            .expect("active subscription expected");

        // Re-subscribe with (epoch, 2) -> reuses the existing active subscriber AND updates owner.
        let sub2 = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": epoch,
                "generation": 2,
            }))
            .await;
        assert_eq!(sub2["ok"], json!(true), "sub2 failed: {sub2}");
        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert_eq!(
                subs.active_generation(session_key),
                Some(gen1),
                "second subscribe should reuse existing active subscriber"
            );
            assert_eq!(
                subs.client_owner_record(session_key),
                Some(ClientOwnershipRecord {
                    owner: ClientSubscriptionOwner {
                        client_epoch: epoch,
                        generation: 2,
                    },
                    state: ClientOwnershipState::Acquired,
                })
            );
        }

        // Stale unsubscribe with (epoch, 1) must be ignored without stopping the active subscription.
        let stale_unsub = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
                "client_epoch": epoch,
                "generation": 1,
            }))
            .await;
        assert_eq!(stale_unsub["ok"], json!(true));
        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert_eq!(
                subs.active_generation(session_key),
                Some(gen1),
                "stale unsubscribe must not stop newer subscription"
            );
            assert_eq!(
                subs.client_owner_record(session_key),
                Some(ClientOwnershipRecord {
                    owner: ClientSubscriptionOwner {
                        client_epoch: epoch,
                        generation: 2,
                    },
                    state: ClientOwnershipState::Acquired,
                })
            );
        }

        // Matching unsubscribe with (epoch, 2) releases ownership and stops the subscription.
        let unsub2 = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
                "client_epoch": epoch,
                "generation": 2,
            }))
            .await;
        assert_eq!(unsub2["ok"], json!(true));
        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert_eq!(subs.active_generation(session_key), None);
            assert_eq!(
                subs.client_owner_record(session_key),
                Some(ClientOwnershipRecord {
                    owner: ClientSubscriptionOwner {
                        client_epoch: epoch,
                        generation: 2,
                    },
                    state: ClientOwnershipState::Released,
                })
            );
        }

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn subscription_ownership_ignores_stale_subscribe_after_newer_unsubscribe() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-sub-owner-stale-sub-{}",
            uuid::Uuid::new_v4()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simstalesub")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Stale subscribe"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Core::with_options(CoreOptions {
            app_mode: AppMode::Desktop,
            state_dir_override: Some(state_dir),
            polytoken_data_dir_override: Some(data_dir),
            polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
            ..CoreOptions::default()
        })
        .await
        .expect("create core");

        let session_key = "local:0simstalesub";

        // Acquire (1, 2) and release (1, 2).
        let sub = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 2,
            }))
            .await;
        assert_eq!(sub["ok"], json!(true));
        let unsub = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 2,
            }))
            .await;
        assert_eq!(unsub["ok"], json!(true));

        // Stale subscribe with strictly older (1, 1) must be rejected cleanly.
        let older_sub = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(older_sub["ok"], json!(false));
        assert_eq!(older_sub["error"]["code"], json!("subscription_cancelled"));
        assert_eq!(
            core.inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .active_generation(session_key),
            None
        );

        // Stale subscribe with equal (1, 2) on already-released owner must also be rejected.
        let equal_sub = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 2,
            }))
            .await;
        assert_eq!(equal_sub["ok"], json!(false));
        assert_eq!(equal_sub["error"]["code"], json!("subscription_cancelled"));
        assert_eq!(
            core.inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .active_generation(session_key),
            None
        );

        // Newer epoch release (2, 1) blocks older epoch (1, 99) subscribe.
        let unsub_epoch2 = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
                "client_epoch": 2,
                "generation": 1,
            }))
            .await;
        assert_eq!(unsub_epoch2["ok"], json!(true));
        let old_epoch_sub = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 99,
            }))
            .await;
        assert_eq!(old_epoch_sub["ok"], json!(false));
        assert_eq!(old_epoch_sub["error"]["code"], json!("subscription_cancelled"));
        assert_eq!(
            core.inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .active_generation(session_key),
            None
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn subscription_ownership_rewind_and_discovery_do_not_revive_released_session() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-sub-owner-no-revive-{}",
            uuid::Uuid::new_v4()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle1 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simnorevive")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("No revive 1"),
        )
        .await
        .expect("start simulator 1");
        handle1
            .write_session_files(&sessions_v1)
            .expect("write session files 1");

        let core = Core::with_options(CoreOptions {
            app_mode: AppMode::Desktop,
            state_dir_override: Some(state_dir),
            polytoken_data_dir_override: Some(data_dir),
            polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
            ..CoreOptions::default()
        })
        .await
        .expect("create core");

        let session_key = "local:0simnorevive";

        // Subscribe and then release ownership.
        let sub = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(sub["ok"], json!(true));
        let unsub = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(unsub["ok"], json!(true));
        assert_eq!(
            core.inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .active_generation(session_key),
            None
        );

        // Delayed rewind on a released session must NOT revive a live subscription.
        let rewind_res = core
            .rpc(json!({
                "type": "rewind_session",
                "session_key": session_key,
                "domains": ["conversation"],
            }))
            .await;
        assert_eq!(rewind_res["ok"], json!(true), "rewind failed: {rewind_res}");
        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert_eq!(
                subs.active_generation(session_key),
                None,
                "rewind must not revive a released subscription"
            );
            assert!(!subs.has_starting_slot(session_key));
        }

        // Discovery signature change (new daemon on new port for same session_id) must NOT revive.
        let handle2 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simnorevive")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("No revive 2"),
        )
        .await
        .expect("start simulator 2");
        handle2
            .write_session_files(&sessions_v1)
            .expect("write session files 2");

        refresh_local_fleet(&core.inner, true)
            .await
            .expect("refresh local fleet");
        tokio::time::sleep(Duration::from_millis(100)).await;
        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert_eq!(
                subs.active_generation(session_key),
                None,
                "discovery signature change must not revive a released subscription"
            );
            assert!(!subs.has_starting_slot(session_key));
        }

        drop(core);
        handle1.shutdown().await;
        handle2.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn subscription_ownership_archive_shuts_down_unconditionally() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-sub-owner-archive-{}",
            uuid::Uuid::new_v4()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simownarch")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Archive unconditional"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Core::with_options(CoreOptions {
            app_mode: AppMode::Desktop,
            state_dir_override: Some(state_dir),
            polytoken_data_dir_override: Some(data_dir),
            polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
            ..CoreOptions::default()
        })
        .await
        .expect("create core");

        let session_key = "local:0simownarch";

        // Subscribe with a high (client_epoch, generation) owner.
        let sub = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 99,
                "generation": 42,
            }))
            .await;
        assert_eq!(sub["ok"], json!(true));
        assert!(core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(session_key)
            .is_some());

        // Archive must shut down the active subscription unconditionally regardless of client owner.
        let archive = core
            .rpc(json!({
                "type": "archive_session",
                "session_key": session_key,
                "confirmed_active_work": true,
            }))
            .await;
        assert_eq!(archive["ok"], json!(true), "archive failed: {archive}");
        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert_eq!(
                subs.active_generation(session_key),
                None,
                "archive must stop active subscription unconditionally"
            );
            assert!(subs.is_client_released(session_key));
        }

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn undo_after_termination_claimed_awaits_shutdown_resolution_and_restores_stopped() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-undo-claimed-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let session_id = "0simundoclaimed";
        let session_key = format!("local:{session_id}");
        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Claimed Shutdown Session"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
        let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
        *core
            .inner
            .test_archive_after_termination_claimed
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str| {
            let entered_tx = Arc::clone(&entered_tx);
            let release_rx = Arc::clone(&release_rx);
            Box::pin(async move {
                if let Some(tx) = entered_tx.lock().expect("entered lock").take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().await.take() {
                    let _ = rx.await;
                }
            })
        }));

        let archive_res = core
            .rpc(json!({
                "type": "archive_session",
                "session_key": session_key,
                "confirmed_active_work": true,
            }))
            .await;
        assert_eq!(archive_res["ok"], json!(true), "archive failed: {archive_res}");
        let undo_token = archive_res["data"]["archived"]["undo_token"]
            .as_str()
            .expect("undo_token present")
            .to_string();

        // Wait until spawn_archive_terminate has atomically claimed termination.
        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("timed out waiting for termination_claimed hook")
            .expect("entered_tx dropped");

        // Fire undo_archive_session while termination is claimed and in flight.
        let core_for_undo = Arc::clone(&core);
        let token_for_undo = undo_token.clone();
        let mut undo_task = tokio::spawn(async move {
            core_for_undo
                .rpc(json!({
                    "type": "undo_archive_session",
                    "undo_token": token_for_undo,
                }))
                .await
        });

        // Undo MUST wait for shutdown resolution rather than restoring as Live mid-shutdown.
        let premature = tokio::time::timeout(Duration::from_millis(120), &mut undo_task).await;
        assert!(
            premature.is_err(),
            "undo_archive_session must await shutdown resolution once termination is claimed"
        );
        {
            let fleet = core.inner.fleet.lock().await;
            assert!(
                !fleet.sessions.contains_key(&session_key),
                "session must not be restored into fleet.sessions mid-shutdown"
            );
            assert!(
                fleet
                    .stopping_sessions
                    .get(&session_key)
                    .is_some_and(|s| s.termination_claimed),
                "stopping_sessions should remain termination_claimed while shutdown runs"
            );
        }

        // Release termination; once daemon shuts down and commits ArchivedStopped, undo resumes
        // and restores the session cleanly as Stopped (not Live).
        let _ = release_tx.send(());
        let undo_res = tokio::time::timeout(Duration::from_secs(5), undo_task)
            .await
            .expect("timed out waiting for undo after shutdown resolved")
            .expect("undo task join");
        assert_eq!(undo_res["ok"], json!(true), "undo failed: {undo_res}");
        assert_eq!(
            undo_res["data"]["restored_session"]["lifecycle"],
            json!("stopped"),
            "undo after confirmed shutdown must restore session as Stopped, not Live: {undo_res}"
        );
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet
                .sessions
                .get(&session_key)
                .expect("restored session present in fleet");
            assert_eq!(rt.summary.lifecycle, SessionLifecycleState::Stopped);
        }

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn stale_reconcile_cannot_abort_newer_daemon_subscription() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-stale-reconcile-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let session_id = "0simstalerec";
        let session_key = format!("local:{session_id}");

        let handle_b = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Daemon B"),
        )
        .await
        .expect("start daemon B");
        handle_b
            .write_session_files(&sessions_v1)
            .expect("write daemon B files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let identity_b = core
            .inner
            .fleet
            .lock()
            .await
            .session_identity(&session_key)
            .expect("identity for daemon B");

        // Replace daemon B with newer daemon C and subscribe to daemon C.
        let handle_c = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Daemon C"),
        )
        .await
        .expect("start daemon C");
        handle_c
            .write_session_files(&sessions_v1)
            .expect("write daemon C files");
        let discovered_c = core
            .inner
            .local
            .discover_active_and_tracked(&HashSet::from([session_id.to_string()]))
            .await
            .expect("discover daemon C")
            .into_iter()
            .find(|s| s.session_id() == session_id)
            .expect("daemon C found");
        register_session(&core.inner, runtime_from_local(discovered_c))
            .await
            .expect("register daemon C");

        let sub_c = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(sub_c["ok"], json!(true), "subscribe daemon C failed: {sub_c}");
        let gen_c = core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(&session_key)
            .expect("active generation for daemon C");

        // Simulate a delayed reconciliation from stale daemon B arriving after daemon C is live.
        reconcile_invalidated_subscriptions(&core.inner, vec![(session_key.clone(), identity_b)])
            .await;

        assert_eq!(
            core.inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .active_generation(&session_key),
            Some(gen_c),
            "stale daemon B reconciliation must never abort or overwrite daemon C's subscription"
        );

        let mut events_rx = core.subscribe();
        let rename_res = core
            .rpc(json!({
                "type": "set_title",
                "session_key": session_key,
                "title": "Daemon C Still Subscribed",
            }))
            .await;
        assert_eq!(rename_res["ok"], json!(true));
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        let mut saw_header = false;
        while tokio::time::Instant::now() < deadline {
            if let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(200), events_rx.recv()).await
            {
                if ev["type"] == json!("session_header_updated")
                    && ev["session_key"] == json!(session_key)
                    && ev["header"]["title"] == json!("Daemon C Still Subscribed")
                {
                    saw_header = true;
                    break;
                }
            }
        }
        assert!(saw_header, "daemon C subscription should keep delivering live events");

        drop(core);
        handle_b.shutdown().await;
        handle_c.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn register_session_with_new_daemon_signature_reconciles_subscription() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-reg-reconcile-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let session_id = "0simregreconcile";
        let session_key = format!("local:{session_id}");

        let handle1 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Initial Daemon"),
        )
        .await
        .expect("start handle1");
        handle1
            .write_session_files(&sessions_v1)
            .expect("write handle1 files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let sub = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(sub["ok"], json!(true), "initial subscribe failed: {sub}");
        let first_gen = core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(&session_key)
            .expect("first active generation");

        let handle2 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Replacement Daemon"),
        )
        .await
        .expect("start handle2");
        handle2
            .write_session_files(&sessions_v1)
            .expect("write handle2 files");
        let discovered2 = core
            .inner
            .local
            .discover_active_and_tracked(&HashSet::from([session_id.to_string()]))
            .await
            .expect("discover handle2")
            .into_iter()
            .find(|s| s.session_id() == session_id)
            .expect("handle2 found");

        let mut events_rx = core.subscribe();
        register_session(&core.inner, runtime_from_local(discovered2))
            .await
            .expect("register replacement runtime");

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let second_gen = loop {
            if let Some(gen) = core
                .inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .active_generation(&session_key)
            {
                if gen > first_gen {
                    break gen;
                }
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "register_session did not reconcile subscription onto replacement daemon"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        };
        assert!(second_gen > first_gen);
        handle1.shutdown().await;

        let rename_res = core
            .rpc(json!({
                "type": "set_title",
                "session_key": session_key,
                "title": "Events From Registered Replacement",
            }))
            .await;
        assert_eq!(rename_res["ok"], json!(true));

        let event_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut saw_live_header = false;
        while tokio::time::Instant::now() < event_deadline {
            if let Ok(Ok(ev)) =
                tokio::time::timeout(Duration::from_millis(200), events_rx.recv()).await
            {
                if ev["type"] == json!("session_header_updated")
                    && ev["session_key"] == json!(session_key)
                    && ev["header"]["title"] == json!("Events From Registered Replacement")
                {
                    saw_live_header = true;
                    break;
                }
            }
        }
        assert!(
            saw_live_header,
            "reconciled subscription from register_session must deliver live events from new daemon"
        );

        drop(core);
        handle2.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn auto_resubscribe_retries_transient_startup_failure_and_respects_unsubscribe() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-resub-retry-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let session_id = "0simresubretry";
        let session_key = format!("local:{session_id}");

        let handle1 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Retry Daemon 1"),
        )
        .await
        .expect("start handle1");
        handle1
            .write_session_files(&sessions_v1)
            .expect("write handle1 files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let sub = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(sub["ok"], json!(true));
        let first_gen = core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(&session_key)
            .expect("first gen");

        // Inject 2 transient startup failures before allowing attempt 3 to succeed.
        let attempts = Arc::new(AtomicU64::new(0));
        let attempts_hook = Arc::clone(&attempts);
        *core
            .inner
            .test_subscribe_before_connect
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str, _gen: u64| {
            let n = attempts_hook.fetch_add(1, AtomicOrdering::SeqCst) + 1;
            if n <= 2 {
                Err(retryable_rpc_error(
                    "transport_error",
                    format!("transient startup failure #{n}"),
                ))
            } else {
                Ok(())
            }
        }));

        let handle2 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Retry Daemon 2"),
        )
        .await
        .expect("start handle2");
        handle2
            .write_session_files(&sessions_v1)
            .expect("write handle2 files");
        let discovered2 = core
            .inner
            .local
            .discover_active_and_tracked(&HashSet::from([session_id.to_string()]))
            .await
            .expect("discover handle2")
            .into_iter()
            .find(|s| s.session_id() == session_id)
            .expect("handle2 found");

        register_session(&core.inner, runtime_from_local(discovered2))
            .await
            .expect("register handle2");

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let second_gen = loop {
            if let Some(gen) = core
                .inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .active_generation(&session_key)
            {
                if gen > first_gen {
                    break gen;
                }
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "auto-resubscribe did not recover after transient startup failures"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        };
        assert!(second_gen > first_gen);
        assert_eq!(attempts.load(AtomicOrdering::SeqCst), 3);

        // Now verify unsubscribe_session stops pending retries cleanly.
        let unsub_attempts = Arc::new(AtomicU64::new(0));
        let unsub_attempts_hook = Arc::clone(&unsub_attempts);
        *core
            .inner
            .test_subscribe_before_connect
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str, _gen: u64| {
            unsub_attempts_hook.fetch_add(1, AtomicOrdering::SeqCst);
            Err(retryable_rpc_error(
                "transport_error",
                "persistent transient failure",
            ))
        }));

        let handle3 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Retry Daemon 3"),
        )
        .await
        .expect("start handle3");
        handle3
            .write_session_files(&sessions_v1)
            .expect("write handle3 files");
        let discovered3 = core
            .inner
            .local
            .discover_active_and_tracked(&HashSet::from([session_id.to_string()]))
            .await
            .expect("discover handle3")
            .into_iter()
            .find(|s| s.session_id() == session_id)
            .expect("handle3 found");

        register_session(&core.inner, runtime_from_local(discovered3))
            .await
            .expect("register handle3");

        // Wait for the first failing attempt to run, then unsubscribe.
        let attempt_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while unsub_attempts.load(AtomicOrdering::SeqCst) == 0 {
            assert!(tokio::time::Instant::now() < attempt_deadline);
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let unsub = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 2,
            }))
            .await;
        assert_eq!(unsub["ok"], json!(true));

        let attempts_after_unsub = unsub_attempts.load(AtomicOrdering::SeqCst);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(
            unsub_attempts.load(AtomicOrdering::SeqCst),
            attempts_after_unsub,
            "auto-resubscribe retries must stop once unsubscribe_session releases intent"
        );
        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert_eq!(subs.active_generation(&session_key), None);
            assert!(!subs.has_starting_slot(&session_key));
        }

        drop(core);
        handle1.shutdown().await;
        handle2.shutdown().await;
        handle3.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn reconcile_cancellation_between_sessions_leaves_no_stranded_starting_slot() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-reconcile-cancel-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let sid_a = "0simcancela";
        let sid_b = "0simcancelb";
        let key_a = format!("local:{sid_a}");
        let key_b = format!("local:{sid_b}");

        let handle_a1 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(sid_a)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Cancel A1"),
        )
        .await
        .expect("start handle A1");
        handle_a1
            .write_session_files(&sessions_v1)
            .expect("write handle A1 files");

        let handle_b1 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(sid_b)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Cancel B1"),
        )
        .await
        .expect("start handle B1");
        handle_b1
            .write_session_files(&sessions_v1)
            .expect("write handle B1 files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        for key in [&key_a, &key_b] {
            let sub = core
                .rpc(json!({
                    "type": "subscribe_session",
                    "session_key": key,
                }))
                .await;
            assert_eq!(sub["ok"], json!(true), "subscribe {key} failed: {sub}");
        }
        let (gen_a1, gen_b1) = {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            (
                subs.active_generation(&key_a).expect("gen_a1"),
                subs.active_generation(&key_b).expect("gen_b1"),
            )
        };
        let (id_a1, id_b1) = {
            let fleet = core.inner.fleet.lock().await;
            (
                fleet.session_identity(&key_a).expect("id_a1"),
                fleet.session_identity(&key_b).expect("id_b1"),
            )
        };

        // Part 1: cancelling before acquiring the fleet lock strands no Starting slots.
        let fleet_guard = core.inner.fleet.lock().await;
        let inner_for_cancel = Arc::clone(&core.inner);
        let key_a_clone = key_a.clone();
        let key_b_clone = key_b.clone();
        let blocked_reconcile = tokio::spawn(async move {
            reconcile_invalidated_subscriptions(
                &inner_for_cancel,
                vec![(key_a_clone, id_a1), (key_b_clone, id_b1)],
            )
            .await;
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        blocked_reconcile.abort();
        let _ = blocked_reconcile.await;
        drop(fleet_guard);
        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert!(!subs.has_starting_slot(&key_a));
            assert!(!subs.has_starting_slot(&key_b));
        }

        // Part 2: replace both daemons and cancel refresh_local_fleet / reconciliation
        // immediately once the first replacement subscriber begins connecting. Because all
        // invalidations are claimed atomically under `fleet -> subscriptions` and spawned
        // synchronously without yielding between them, NEITHER key_a nor key_b is lost and
        // no Starting slot is stranded.
        let handle_a2 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(sid_a)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Cancel A2"),
        )
        .await
        .expect("start handle A2");
        handle_a2
            .write_session_files(&sessions_v1)
            .expect("write handle A2 files");

        let handle_b2 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(sid_b)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Cancel B2"),
        )
        .await
        .expect("start handle B2");
        handle_b2
            .write_session_files(&sessions_v1)
            .expect("write handle B2 files");

        let (first_connect_tx, first_connect_rx) = tokio::sync::oneshot::channel::<String>();
        let first_connect_tx = Arc::new(StdMutex::new(Some(first_connect_tx)));
        *core
            .inner
            .test_subscribe_before_connect
            .lock()
            .expect("hook lock") = Some(Arc::new(move |key: &str, _gen: u64| {
            if let Some(tx) = first_connect_tx.lock().expect("tx lock").take() {
                let _ = tx.send(key.to_string());
            }
            Ok(())
        }));

        let inner_for_refresh = Arc::clone(&core.inner);
        let refresh_task = tokio::spawn(async move {
            let _ = refresh_local_fleet(&inner_for_refresh, false).await;
        });

        let _first_key = tokio::time::timeout(Duration::from_secs(5), first_connect_rx)
            .await
            .expect("timed out waiting for first replacement subscriber connect")
            .expect("first_connect_tx dropped");

        // Abort the caller immediately after the first replacement starts connecting.
        refresh_task.abort();
        let _ = refresh_task.await;

        // Wait for BOTH key_a and key_b to finish reconciling onto their replacement daemons.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let (cur_a, cur_b, start_a, start_b) = {
                let subs = core.inner.subscriptions.lock().expect("subs lock");
                (
                    subs.active_generation(&key_a),
                    subs.active_generation(&key_b),
                    subs.has_starting_slot(&key_a),
                    subs.has_starting_slot(&key_b),
                )
            };
            if cur_a.is_some_and(|g| g > gen_a1)
                && cur_b.is_some_and(|g| g > gen_b1)
                && !start_a
                && !start_b
            {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "both key_a and key_b must reconcile without losing invalidations or stranding Starting slots (a={cur_a:?}/start={start_a}, b={cur_b:?}/start={start_b})"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        drop(core);
        handle_a1.shutdown().await;
        handle_b1.shutdown().await;
        handle_a2.shutdown().await;
        handle_b2.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn same_daemon_reregistration_preserves_runtime_gen_for_inflight_resubscribe() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-same-daemon-rereg-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let session_id = "0simsamedmn";
        let session_key = format!("local:{session_id}");

        let handle1 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Same Daemon 1"),
        )
        .await
        .expect("start handle1");
        handle1
            .write_session_files(&sessions_v1)
            .expect("write handle1 files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let sub1 = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(sub1["ok"], json!(true), "sub1 failed: {sub1}");
        let gen1 = core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(&session_key)
            .expect("gen1");

        // Fail the first reconnect attempt transiently so run_auto_resubscribe enters retry
        // backoff, and notify the test as soon as attempt 1 runs.
        let attempts = Arc::new(AtomicUsize::new(0));
        let (first_fail_tx, first_fail_rx) = tokio::sync::oneshot::channel::<()>();
        let first_fail_tx = Arc::new(StdMutex::new(Some(first_fail_tx)));
        let attempts_hook = Arc::clone(&attempts);
        let key_hook = session_key.clone();
        *core
            .inner
            .test_subscribe_before_connect
            .lock()
            .expect("hook lock") = Some(Arc::new(move |key: &str, _gen: u64| {
            if key != key_hook {
                return Ok(());
            }
            let n = attempts_hook.fetch_add(1, AtomicOrdering::SeqCst);
            if n == 0 {
                if let Some(tx) = first_fail_tx.lock().expect("tx lock").take() {
                    let _ = tx.send(());
                }
                return Err(RpcError {
                    code: "transient_connect_error".to_string(),
                    message: "simulated transient failure".to_string(),
                    http_status: None,
                    retryable: Some(true),
                    raw: None,
                });
            }
            Ok(())
        }));

        // Start replacement daemon 2 and register it.
        let handle2 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Same Daemon 2"),
        )
        .await
        .expect("start handle2");
        handle2
            .write_session_files(&sessions_v1)
            .expect("write handle2 files");
        let discovered2 = core
            .inner
            .local
            .discover_active_and_tracked(&HashSet::from([session_id.to_string()]))
            .await
            .expect("discover handle2")
            .into_iter()
            .find(|s| s.session_id() == session_id)
            .expect("handle2 found");

        register_session(&core.inner, runtime_from_local(discovered2.clone()))
            .await
            .expect("register handle2");

        let identity_after_d2 = core
            .inner
            .fleet
            .lock()
            .await
            .session_identity(&session_key)
            .expect("identity after d2");

        // Wait for attempt 1 to fail so run_auto_resubscribe is in backoff.
        tokio::time::timeout(Duration::from_secs(3), first_fail_rx)
            .await
            .expect("timed out waiting for first failed attempt")
            .expect("first_fail_tx dropped");

        // Re-register the SAME daemon 2 while retry backoff is in flight.
        register_session(&core.inner, runtime_from_local(discovered2))
            .await
            .expect("re-register same handle2");

        let identity_after_rereg = core
            .inner
            .fleet
            .lock()
            .await
            .session_identity(&session_key)
            .expect("identity after rereg");
        assert_eq!(
            identity_after_rereg, identity_after_d2,
            "same-daemon re-registration must preserve runtime_gen so in-flight retries continue"
        );

        // Retry attempt 2 must succeed cleanly and establish an active subscription to daemon 2.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let active = core
                .inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .active_generation(&session_key);
            if active.is_some_and(|g| g > gen1) {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "in-flight auto-resubscribe retry did not complete after same-daemon re-registration (attempts={})",
                attempts.load(AtomicOrdering::SeqCst)
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(attempts.load(AtomicOrdering::SeqCst) >= 2);

        drop(core);
        handle1.shutdown().await;
        handle2.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn undo_after_stop_not_confirmed_preserves_fresh_subscription() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-undo-stop-unconfirmed-sub-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let session_id = "0simundokeep";
        let session_key = format!("local:{session_id}");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Undo StopNotConfirmed"),
        )
        .await
        .expect("start simulator");
        // Ignore /terminate so shutdown verification fails (`StopNotConfirmed`) and restores
        // the live session while keeping the daemon HTTP server reachable for a fresh subscribe.
        handle
            .controller()
            .set_terminate_behavior(pt_sim::SimTerminateBehavior::Ignore);
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let (term_entered_tx, term_entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (term_release_tx, term_release_rx) = tokio::sync::oneshot::channel::<()>();
        let term_entered_tx = Arc::new(StdMutex::new(Some(term_entered_tx)));
        let term_release_rx = Arc::new(AsyncMutex::new(Some(term_release_rx)));
        *core
            .inner
            .test_archive_after_termination_claimed
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str| {
            let entered_tx = Arc::clone(&term_entered_tx);
            let release_rx = Arc::clone(&term_release_rx);
            Box::pin(async move {
                if let Some(tx) = entered_tx.lock().expect("entered lock").take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().await.take() {
                    let _ = rx.await;
                }
            })
        }));

        let (undo_resumed_tx, undo_resumed_rx) = tokio::sync::oneshot::channel::<()>();
        let (undo_release_tx, undo_release_rx) = tokio::sync::oneshot::channel::<()>();
        let undo_resumed_tx = Arc::new(StdMutex::new(Some(undo_resumed_tx)));
        let undo_release_rx = Arc::new(AsyncMutex::new(Some(undo_release_rx)));
        *core
            .inner
            .test_undo_after_termination_wait
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str| {
            let resumed_tx = Arc::clone(&undo_resumed_tx);
            let release_rx = Arc::clone(&undo_release_rx);
            Box::pin(async move {
                if let Some(tx) = resumed_tx.lock().expect("resumed lock").take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().await.take() {
                    let _ = rx.await;
                }
            })
        }));

        let archive_res = core
            .rpc(json!({
                "type": "archive_session",
                "session_key": session_key,
                "confirmed_active_work": true,
            }))
            .await;
        assert_eq!(archive_res["ok"], json!(true), "archive failed: {archive_res}");
        let undo_token = archive_res["data"]["archived"]["undo_token"]
            .as_str()
            .expect("undo_token")
            .to_string();

        tokio::time::timeout(Duration::from_secs(5), term_entered_rx)
            .await
            .expect("timed out waiting for termination_claimed")
            .expect("term_entered_tx dropped");

        let core_for_undo = Arc::clone(&core);
        let undo_task = tokio::spawn(async move {
            core_for_undo
                .rpc(json!({
                    "type": "undo_archive_session",
                    "undo_token": undo_token,
                }))
                .await
        });

        // Give undo a moment to subscribe to resolution_tx, then release termination so
        // StopNotConfirmed restores the session and resolves the watch channel.
        tokio::time::sleep(Duration::from_millis(40)).await;
        let _ = term_release_tx.send(());

        // Wait until StopNotConfirmed has restored the session and undo is paused right
        // before re-acquiring the fleet lock.
        tokio::time::timeout(Duration::from_secs(10), undo_resumed_rx)
            .await
            .expect("timed out waiting for undo_after_termination_wait")
            .expect("undo_resumed_tx dropped");

        // Acquire a fresh subscription on the restored session before undo finishes resuming.
        let fresh_sub = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 2,
                "generation": 1,
            }))
            .await;
        assert_eq!(fresh_sub["ok"], json!(true), "fresh_sub failed: {fresh_sub}");
        let fresh_gen = core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(&session_key)
            .expect("fresh subscription active");

        // Release undo and verify it succeeds WITHOUT aborting the fresh subscription or
        // erasing its intent.
        let _ = undo_release_tx.send(());
        let undo_res = tokio::time::timeout(Duration::from_secs(5), undo_task)
            .await
            .expect("undo task timed out")
            .expect("undo task join");
        assert_eq!(undo_res["ok"], json!(true), "undo failed: {undo_res}");

        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert_eq!(
                subs.active_generation(&session_key),
                Some(fresh_gen),
                "undo on already-restored StopNotConfirmed branch must not abort fresh subscription"
            );
            assert!(
                subs.has_subscription_intent(&session_key),
                "undo on already-restored StopNotConfirmed branch must not erase subscription intent"
            );
            assert_eq!(
                subs.client_owner_record(&session_key),
                Some(ClientOwnershipRecord {
                    owner: ClientSubscriptionOwner {
                        client_epoch: 2,
                        generation: 1,
                    },
                    state: ClientOwnershipState::Acquired,
                })
            );
        }

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn rewind_during_retry_backoff_and_transient_error_recovers_with_rewind_reason() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-rewind-backoff-retry-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let session_id = "0simrewindretry";
        let session_key = format!("local:{session_id}");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Rewind Retry"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let mut events_rx = core.subscribe();

        // Subscribe initially so subscription_intent is set, then simulate retry backoff
        // (slot removed while subscription_intent remains true).
        let sub = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(sub["ok"], json!(true), "subscribe failed: {sub}");
        {
            let mut subs = core.inner.subscriptions.lock().expect("subs lock");
            if let Some(entry) = subs.invalidate_and_remove(&session_key) {
                entry.task.abort();
            }
            assert!(!subs.slots.contains_key(&session_key));
            assert!(subs.has_subscription_intent(&session_key));
        }

        // Fail the first reconnect attempt during rewind transiently so rewind exercises
        // run_auto_resubscribe retry handling while preserving SnapshotReplaceReason::Rewind.
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_hook = Arc::clone(&attempts);
        let key_hook = session_key.clone();
        *core
            .inner
            .test_subscribe_before_connect
            .lock()
            .expect("hook lock") = Some(Arc::new(move |key: &str, _gen: u64| {
            if key != key_hook {
                return Ok(());
            }
            let n = attempts_hook.fetch_add(1, AtomicOrdering::SeqCst);
            if n == 0 {
                return Err(RpcError {
                    code: "transient_rewind_connect".to_string(),
                    message: "simulated transient rewind reconnect error".to_string(),
                    http_status: None,
                    retryable: Some(true),
                    raw: None,
                });
            }
            Ok(())
        }));

        let rewind_res = core
            .rpc(json!({
                "type": "rewind_session",
                "session_key": session_key,
                "domains": ["conversation"],
            }))
            .await;
        assert_eq!(rewind_res["ok"], json!(true), "rewind failed: {rewind_res}");
        assert!(
            rewind_res["data"]["daemon_epoch"].is_string()
                && rewind_res["data"]["cursor"].is_string(),
            "rewind during retry backoff must return a live snapshot, not a stopped snapshot: {rewind_res}"
        );
        assert!(
            attempts.load(AtomicOrdering::SeqCst) >= 2,
            "rewind must retry transient reconnect errors via run_auto_resubscribe"
        );
        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert!(
                subs.active_generation(&session_key).is_some(),
                "rewind must leave an active live subscription after retry recovery"
            );
        }

        // Verify SnapshotReplaceReason::Rewind was preserved on the emitted snapshot event.
        let mut saw_rewind_replace = false;
        let drain_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < drain_deadline {
            match tokio::time::timeout(Duration::from_millis(100), events_rx.recv()).await {
                Ok(Ok(ev))
                    if ev["type"] == json!("session_snapshot_replaced")
                        && ev["session_key"] == json!(session_key)
                        && ev["reason"] == json!("rewind") =>
                {
                    saw_rewind_replace = true;
                    break;
                }
                Ok(Ok(_)) => continue,
                _ => break,
            }
        }
        assert!(
            saw_rewind_replace,
            "rewind recovery must emit SessionSnapshotReplaced with SnapshotReplaceReason::Rewind"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn rewind_does_not_abort_or_supersede_newer_subscribe_in_runtime_gap() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-rewind-gap-race-{}",
            uuid::Uuid::new_v4()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simrewindgap")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Rewind gap race"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let session_key = "local:0simrewindgap";

        // Establish an initial subscription with (1, 1).
        let sub1 = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(sub1["ok"], json!(true), "sub1 failed: {sub1}");
        let sub1_gen = core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(session_key)
            .expect("sub1 should be active");

        // Pause rewind after its daemon RPC and before post-RPC subscription validation.
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
        let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
        *core
            .inner
            .test_rewind_after_invalidate
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str| {
            let entered_tx = Arc::clone(&entered_tx);
            let release_rx = Arc::clone(&release_rx);
            Box::pin(async move {
                if let Some(tx) = entered_tx.lock().expect("entered lock").take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().await.take() {
                    let _ = rx.await;
                }
            })
        }));

        let core_for_rewind = Arc::clone(&core);
        let rewind_task = tokio::spawn(async move {
            core_for_rewind
                .rpc(json!({
                    "type": "rewind_session",
                    "session_key": session_key,
                    "domains": ["conversation"],
                }))
                .await
        });

        tokio::time::timeout(Duration::from_secs(3), entered_rx)
            .await
            .expect("rewind did not reach post-RPC hook")
            .expect("entered_tx dropped");

        // While rewind is paused, release (1, 1) and establish a genuinely replaced
        // post-rewind subscription for (2, 1) so the backend generation advances.
        let unsub1 = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(unsub1["ok"], json!(true), "unsub1 failed: {unsub1}");
        let sub2 = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 2,
                "generation": 1,
            }))
            .await;
        assert_eq!(sub2["ok"], json!(true), "sub2 failed: {sub2}");
        let sub2_gen = core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(session_key)
            .expect("sub2 should be active");
        assert!(
            sub2_gen > sub1_gen,
            "replaced subscription must advance backend generation (sub1={sub1_gen}, sub2={sub2_gen})"
        );

        // Release rewind and verify it completes without aborting or superseding sub2.
        let _ = release_tx.send(());
        let rewind_res = tokio::time::timeout(Duration::from_secs(5), rewind_task)
            .await
            .expect("rewind task timed out")
            .expect("rewind task join");
        assert_eq!(rewind_res["ok"], json!(true), "rewind failed: {rewind_res}");

        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert_eq!(
                subs.active_generation(session_key),
                Some(sub2_gen),
                "rewind must not abort or supersede newer subscribe_session arriving in gap"
            );
            assert_eq!(
                subs.client_owner_record(session_key),
                Some(ClientOwnershipRecord {
                    owner: ClientSubscriptionOwner {
                        client_epoch: 2,
                        generation: 1,
                    },
                    state: ClientOwnershipState::Acquired,
                })
            );
        }

        let _ = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
                "client_epoch": 2,
                "generation": 1,
            }))
            .await;
        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn untagged_subscribe_and_unsubscribe_cannot_overwrite_or_tear_down_tagged_owner() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-sub-owner-untagged-{}",
            uuid::Uuid::new_v4()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id("0simuntagged")
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Untagged guard"),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Core::with_options(CoreOptions {
            app_mode: AppMode::Desktop,
            state_dir_override: Some(state_dir),
            polytoken_data_dir_override: Some(data_dir),
            polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
            ..CoreOptions::default()
        })
        .await
        .expect("create core");

        let session_key = "local:0simuntagged";

        // Establish a tagged subscription with (1, 1).
        let tagged_sub = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(tagged_sub["ok"], json!(true), "tagged_sub failed: {tagged_sub}");
        let tagged_gen = core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(session_key)
            .expect("tagged subscription active");

        // Untagged (neither field, or only one field) subscribe_session must be rejected.
        for untagged_req in [
            json!({"type": "subscribe_session", "session_key": session_key}),
            json!({"type": "subscribe_session", "session_key": session_key, "client_epoch": 99}),
            json!({"type": "subscribe_session", "session_key": session_key, "generation": 99}),
        ] {
            let res = core.rpc(untagged_req).await;
            assert_eq!(res["ok"], json!(false), "expected untagged subscribe rejection: {res}");
            assert_eq!(res["error"]["code"], json!("subscription_cancelled"));
        }

        // Untagged (neither field, or only one field) unsubscribe_session must be ignored
        // without tearing down the tagged subscription.
        for untagged_unsub in [
            json!({"type": "unsubscribe_session", "session_key": session_key}),
            json!({"type": "unsubscribe_session", "session_key": session_key, "client_epoch": 99}),
            json!({"type": "unsubscribe_session", "session_key": session_key, "generation": 99}),
        ] {
            let res = core.rpc(untagged_unsub).await;
            assert_eq!(res["ok"], json!(true));
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert_eq!(
                subs.active_generation(session_key),
                Some(tagged_gen),
                "untagged unsubscribe must not tear down tagged subscription"
            );
            assert_eq!(
                subs.client_owner_record(session_key),
                Some(ClientOwnershipRecord {
                    owner: ClientSubscriptionOwner {
                        client_epoch: 1,
                        generation: 1,
                    },
                    state: ClientOwnershipState::Acquired,
                })
            );
        }

        // Release tagged ownership with matching (1, 1).
        let tagged_unsub = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(tagged_unsub["ok"], json!(true));

        // Untagged subscribe_session must NOT resurrect released tagged ownership.
        let resurrect = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(resurrect["ok"], json!(false));
        assert_eq!(resurrect["error"]["code"], json!("subscription_cancelled"));
        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert_eq!(subs.active_generation(session_key), None);
            assert_eq!(
                subs.client_owner_record(session_key),
                Some(ClientOwnershipRecord {
                    owner: ClientSubscriptionOwner {
                        client_epoch: 1,
                        generation: 1,
                    },
                    state: ClientOwnershipState::Released,
                })
            );
        }

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn bootstrap_incarnation_id_is_stable_per_core_and_distinct_across_cores() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-incarnation-id-{}",
            uuid::Uuid::new_v4()
        ));
        let state_dir_1 = tmp.join("state1");
        let data_dir_1 = tmp.join("data1");
        let state_dir_2 = tmp.join("state2");
        let data_dir_2 = tmp.join("data2");

        let core1 = Core::with_options(CoreOptions {
            app_mode: AppMode::Desktop,
            state_dir_override: Some(state_dir_1),
            polytoken_data_dir_override: Some(data_dir_1),
            polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
            ..CoreOptions::default()
        })
        .await
        .expect("create core1");

        let boot1a = core1.rpc(json!({ "type": "get_bootstrap" })).await;
        let boot1b = core1.rpc(json!({ "type": "get_bootstrap" })).await;
        assert_eq!(boot1a["ok"], json!(true));
        assert_eq!(boot1b["ok"], json!(true));
        let id1a = boot1a["data"]["backend_incarnation_id"]
            .as_str()
            .expect("backend_incarnation_id 1a");
        let id1b = boot1b["data"]["backend_incarnation_id"]
            .as_str()
            .expect("backend_incarnation_id 1b");
        assert!(!id1a.is_empty());
        assert_eq!(id1a, id1b, "same Core instance must keep the same incarnation id");

        let core2 = Core::with_options(CoreOptions {
            app_mode: AppMode::Desktop,
            state_dir_override: Some(state_dir_2),
            polytoken_data_dir_override: Some(data_dir_2),
            polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
            ..CoreOptions::default()
        })
        .await
        .expect("create core2");

        let boot2 = core2.rpc(json!({ "type": "get_bootstrap" })).await;
        assert_eq!(boot2["ok"], json!(true));
        let id2 = boot2["data"]["backend_incarnation_id"]
            .as_str()
            .expect("backend_incarnation_id 2");
        assert!(!id2.is_empty());
        assert_ne!(id1a, id2, "distinct Core instances must have distinct incarnation ids");

        drop(core1);
        drop(core2);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    fn make_polled_sync(
        cursor: &str,
        active_turn: Option<(&str, u64, &str)>,
        notification_count: u64,
    ) -> SessionSyncSnapshotV1 {
        let turn_val = active_turn.map(|(prompt_id, generation, phase)| {
            json!({
                "generation": generation,
                "phase": phase,
                "prompt_id": prompt_id,
                "cancel_requested": false,
            })
        });
        serde_json::from_value(json!({
            "version": 1,
            "daemon_epoch": "ep-1",
            "cursor": cursor,
            "catalog_revision": "cat-1",
            "actions": {
                "can_submit_prompt": active_turn.is_none(),
                "can_cancel_turn": active_turn.is_some(),
                "can_queue_input": true,
                "can_dequeue_newest": false,
                "can_switch_selection": true,
                "can_compact": true
            },
            "turn": turn_val,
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
        .expect("sync")
    }

    fn make_polled_state(turn_in_flight: bool, systemic_failure: Value) -> SessionStateSnapshot {
        serde_json::from_value(json!({
            "session_id": "s-poll",
            "active_facet": "default",
            "active_model": "test-model",
            "session_title": "Polled",
            "turn_in_flight": turn_in_flight,
            "systemic_failure": systemic_failure,
        }))
        .expect("state")
    }

    fn make_history_tail(items: Vec<Value>, total_items: u64) -> HistoryTail {
        let page: pt_wire::PublicHistoryPageV1 = serde_json::from_value(json!({
            "checkpoint_id": "cp-1",
            "expires_at": "2099-01-01T00:00:00Z",
            "total_items": total_items,
            "truncated": false,
            "items": items,
        }))
        .expect("page");
        HistoryTail {
            pages: vec![pt_client::Fetched {
                value: page,
                diagnostics: Vec::new(),
            }],
            total_items: Some(total_items),
            next_page: None,
            restarted_from_fresh: false,
        }
    }

    fn user_history_item(raw_index: u64, prompt_id: &str) -> Value {
        json!({
            "raw_index": raw_index,
            "lineage": "main",
            "prompt_id": prompt_id,
            "emitted_at": "2026-12-20T12:00:00Z",
            "attribution": { "provenance": "user", "secret_coverage": "none" },
            "body": {
                "type": "user_message",
                "content": { "text": "hi", "truncated": false },
            }
        })
    }

    fn outcome_history_item(raw_index: u64, prompt_id: &str, outcome: &str) -> Value {
        json!({
            "raw_index": raw_index,
            "lineage": "main",
            "prompt_id": prompt_id,
            "emitted_at": "2026-12-20T12:00:02Z",
            "attribution": { "provenance": "system", "secret_coverage": "none" },
            "body": {
                "type": "turn_outcome_v1",
                "prompt_id": prompt_id,
                "outcome": outcome,
                "ended_at": "2026-12-20T12:00:02Z",
            }
        })
    }

    fn poll_step(
        tracker: &mut BackgroundTracker,
        sync: &SessionSyncSnapshotV1,
        state: &SessionStateSnapshot,
        history_tail: Option<Result<&HistoryTail, &str>>,
        last_active_at_ms: &mut Option<u64>,
    ) {
        let offset = tracker.history_offset;
        apply_polled_activity_snapshot(
            tracker,
            sync,
            state,
            offset,
            false,
            history_tail,
            last_active_at_ms,
        );
    }

    #[test]
    fn history_scan_uses_prompt_time_and_ignores_later_outcomes() {
        let mut tracker = BackgroundTracker::default();
        let mut last_active = None;
        let tail = make_history_tail(
            vec![
                user_history_item(0, "t1"),
                outcome_history_item(1, "t1", "completed"),
            ],
            2,
        );
        poll_step(
            &mut tracker,
            &make_polled_sync("c1", None, 2),
            &make_polled_state(false, Value::Null),
            Some(Ok(&tail)),
            &mut last_active,
        );
        let prompt = pt_client::parse_rfc3339_ms("2026-12-20T12:00:00Z").unwrap() as u64;
        assert_eq!(tracker.last_user_prompt_at_ms, Some(prompt));
        assert_eq!(last_active, Some(prompt + 2000));
    }

    #[test]
    fn polled_activity_new_turn_retires_error_and_unread() {
        let mut tracker = BackgroundTracker::default();
        let mut last_active = None;
        let init_tail = make_history_tail(vec![], 0);
        poll_step(
            &mut tracker,
            &make_polled_sync("c0", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&init_tail)),
            &mut last_active,
        );

        // Turn 1 fails in history tail.
        let fail_tail = make_history_tail(
            vec![
                user_history_item(0, "t1"),
                outcome_history_item(1, "t1", "failed"),
            ],
            2,
        );
        poll_step(
            &mut tracker,
            &make_polled_sync("c1", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&fail_tail)),
            &mut last_active,
        );
        let s = tracker.activity.summary(0, 0, None);
        assert!(!s.turn_in_flight);
        assert!(s.unread_error);
        assert_eq!(s.error_domains.turn.as_deref(), Some("Turn failed"));

        // Turn 2 starts -> retires turn 1's error and unread state.
        let start_tail = make_history_tail(vec![user_history_item(2, "t2")], 3);
        poll_step(
            &mut tracker,
            &make_polled_sync("c2", Some(("t2", 2, "streaming")), 0),
            &make_polled_state(true, Value::Null),
            Some(Ok(&start_tail)),
            &mut last_active,
        );
        let s = tracker.activity.summary(0, 0, None);
        assert!(s.turn_in_flight);
        assert!(!s.unread_error);
        assert!(!s.unread_completion);
        assert_eq!(s.error_domains.turn, None);
        assert_eq!(s.discreet_error, None);
    }

    #[test]
    fn polled_activity_completion_marks_unread_once_independent_of_notification_count() {
        let mut tracker = BackgroundTracker::default();
        let mut last_active = None;
        let init_tail = make_history_tail(vec![], 0);
        // Initial poll with notification_count = 9 must NOT mark unread_completion.
        poll_step(
            &mut tracker,
            &make_polled_sync("c0", None, 9),
            &make_polled_state(false, Value::Null),
            Some(Ok(&init_tail)),
            &mut last_active,
        );
        assert!(!tracker.activity.summary(0, 0, None).unread_completion);

        // Confirmed completion in history tail marks unread even with notification_count = 0.
        let done_tail = make_history_tail(
            vec![
                user_history_item(0, "t1"),
                outcome_history_item(1, "t1", "completed"),
            ],
            2,
        );
        poll_step(
            &mut tracker,
            &make_polled_sync("c1", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&done_tail)),
            &mut last_active,
        );
        assert!(tracker.activity.summary(0, 0, None).unread_completion);

        // Clearing unread; subsequent poll with notification_count = 9 and duplicate outcome
        // must NOT re-mark unread_completion.
        tracker
            .activity
            .apply(ActivityTransition::SetUnread { unread: false });
        let dup_tail = make_history_tail(vec![outcome_history_item(2, "t1", "completed")], 3);
        poll_step(
            &mut tracker,
            &make_polled_sync("c2", None, 9),
            &make_polled_state(false, Value::Null),
            Some(Ok(&dup_tail)),
            &mut last_active,
        );
        assert!(!tracker.activity.summary(0, 0, None).unread_completion);
    }

    #[test]
    fn polled_activity_cancellation_and_intervening_outcomes_processed_in_order() {
        let mut tracker = BackgroundTracker::default();
        let mut last_active = None;
        let init_tail = make_history_tail(vec![], 0);
        poll_step(
            &mut tracker,
            &make_polled_sync("c0", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&init_tail)),
            &mut last_active,
        );

        // Single history tail contains multiple intervening turns:
        // t1 failed -> t2 started & cancelled.
        let intervening_tail = make_history_tail(
            vec![
                user_history_item(0, "t1"),
                outcome_history_item(1, "t1", "failed"),
                user_history_item(2, "t2"),
                outcome_history_item(3, "t2", "cancelled"),
            ],
            4,
        );
        poll_step(
            &mut tracker,
            &make_polled_sync("c1", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&intervening_tail)),
            &mut last_active,
        );
        let s = tracker.activity.summary(0, 0, None);
        assert!(!s.turn_in_flight);
        assert!(!s.unread_completion);
        assert!(!s.unread_error);
        assert_eq!(s.error_domains.turn, None);
        assert_eq!(s.discreet_error, None);
    }

    #[test]
    fn polled_activity_ignores_older_outcomes_and_keeps_disappearing_turn_pending_without_advancing_cursor() {
        let mut tracker = BackgroundTracker::default();
        let mut last_active = None;
        let init_tail = make_history_tail(vec![], 0);
        poll_step(
            &mut tracker,
            &make_polled_sync("c0", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&init_tail)),
            &mut last_active,
        );

        // Poll 1: t1 starts and is in-flight.
        let t1_start = make_history_tail(vec![user_history_item(0, "t1")], 1);
        poll_step(
            &mut tracker,
            &make_polled_sync("c1", Some(("t1", 1, "streaming")), 0),
            &make_polled_state(true, Value::Null),
            Some(Ok(&t1_start)),
            &mut last_active,
        );
        assert_eq!(tracker.history_offset, 1);
        assert_eq!(tracker.last_raw_index, Some(0));
        assert_eq!(tracker.last_cursor, "c1");
        assert!(tracker.activity.turn_in_flight());

        // Poll 2: t1 disappears from /sync and /state BEFORE its outcome is visible in history!
        let empty_tail = make_history_tail(vec![], 1);
        poll_step(
            &mut tracker,
            &make_polled_sync("c2", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&empty_tail)),
            &mut last_active,
        );
        // Must stay pending, NOT infer success, and NOT advance history_offset / last_raw_index / last_cursor!
        assert!(tracker.activity.is_outcome_pending());
        assert!(tracker.activity.turn_in_flight());
        assert!(!tracker.activity.summary(0, 0, None).unread_completion);
        assert_eq!(tracker.history_offset, 1);
        assert_eq!(tracker.last_raw_index, Some(0));
        assert_eq!(tracker.last_cursor, "c1");

        // Poll 3: retry from offset 1 now observes t1's actual completed outcome -> resolves and advances cursor!
        let resolved_tail = make_history_tail(vec![outcome_history_item(1, "t1", "completed")], 2);
        poll_step(
            &mut tracker,
            &make_polled_sync("c3", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&resolved_tail)),
            &mut last_active,
        );
        assert!(!tracker.activity.is_outcome_pending());
        assert!(!tracker.activity.turn_in_flight());
        assert!(tracker.activity.summary(0, 0, None).unread_completion);
        assert_eq!(tracker.history_offset, 2);
        assert_eq!(tracker.last_raw_index, Some(1));
        assert_eq!(tracker.last_cursor, "c3");

        // Poll 4: t2 starts; late outcome for older t1 is ignored.
        let t2_and_stale_t1 = make_history_tail(
            vec![
                user_history_item(2, "t2"),
                outcome_history_item(3, "t1", "failed"),
            ],
            4,
        );
        poll_step(
            &mut tracker,
            &make_polled_sync("c4", Some(("t2", 2, "streaming")), 0),
            &make_polled_state(true, Value::Null),
            Some(Ok(&t2_and_stale_t1)),
            &mut last_active,
        );
        let s = tracker.activity.summary(0, 0, None);
        assert!(s.turn_in_flight);
        assert_eq!(s.error_domains.turn, None);
    }

    #[test]
    fn polled_activity_typed_error_domains_and_in_flight_turn_with_error_stays_working() {
        let mut tracker = BackgroundTracker::default();
        let mut last_active = None;
        let init_tail = make_history_tail(vec![], 0);
        poll_step(
            &mut tracker,
            &make_polled_sync("c0", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&init_tail)),
            &mut last_active,
        );

        // Turn 1 starts while systemic_failure AND history fetch error are present -> still working!
        poll_step(
            &mut tracker,
            &make_polled_sync("c1", Some(("t1", 1, "streaming")), 0),
            &make_polled_state(true, json!({ "reason": "disk full" })),
            Some(Err("timeout")),
            &mut last_active,
        );
        let s = tracker.activity.summary(0, 0, None);
        assert!(s.turn_in_flight);
        assert_eq!(s.error_domains.systemic.as_deref(), Some("disk full"));
        assert!(s.error_domains.history.is_some());
        assert_eq!(s.discreet_error.as_deref(), Some("disk full"));
        // Cursor did not advance on history fetch error.
        assert_eq!(tracker.last_cursor, "c0");

        // Next poll: history tail succeeds with t1 failed; systemic clears -> ONLY systemic & history clear, turn error stays!
        let fail_tail = make_history_tail(
            vec![
                user_history_item(0, "t1"),
                outcome_history_item(1, "t1", "failed"),
            ],
            2,
        );
        poll_step(
            &mut tracker,
            &make_polled_sync("c2", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&fail_tail)),
            &mut last_active,
        );
        let s = tracker.activity.summary(0, 0, None);
        assert!(!s.turn_in_flight);
        assert_eq!(s.error_domains.systemic, None);
        assert_eq!(s.error_domains.history, None);
        assert_eq!(s.error_domains.turn.as_deref(), Some("Turn failed"));
        assert_eq!(s.discreet_error.as_deref(), Some("Turn failed"));
    }

    #[test]
    fn polled_activity_sync_active_turn_with_outcome_in_history_tail_settles_cleanly() {
        let mut tracker = BackgroundTracker::default();
        let mut last_active = None;
        let init_tail = make_history_tail(vec![], 0);
        poll_step(
            &mut tracker,
            &make_polled_sync("c0", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&init_tail)),
            &mut last_active,
        );

        // Race: `/sync` + `/state` still report turn A active, while the subsequent history tail
        // already contains A's terminal outcome. Must settle A cleanly without reopening it or
        // stranding the next idle poll pending!
        let race_tail = make_history_tail(
            vec![
                user_history_item(0, "turn-a"),
                outcome_history_item(1, "turn-a", "completed"),
            ],
            2,
        );
        poll_step(
            &mut tracker,
            &make_polled_sync("c1", Some(("turn-a", 1, "streaming")), 0),
            &make_polled_state(true, Value::Null),
            Some(Ok(&race_tail)),
            &mut last_active,
        );
        let s = tracker.activity.summary(0, 0, None);
        assert!(!s.turn_in_flight);
        assert!(!tracker.activity.is_outcome_pending());
        assert!(s.unread_completion);
        assert_eq!(tracker.history_offset, 2);
        assert_eq!(tracker.last_raw_index, Some(1));
        assert_eq!(tracker.last_cursor, "c1");

        // Next idle poll sees empty tail -> remains settled and NOT pending!
        let empty_tail = make_history_tail(vec![], 2);
        poll_step(
            &mut tracker,
            &make_polled_sync("c2", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&empty_tail)),
            &mut last_active,
        );
        let s2 = tracker.activity.summary(0, 0, None);
        assert!(!s2.turn_in_flight);
        assert!(!tracker.activity.is_outcome_pending());
        assert!(s2.unread_completion);
        assert_eq!(tracker.last_cursor, "c2");
    }

    #[test]
    fn polled_activity_initial_history_fetch_failure_retries_without_marking_old_turns_unread() {
        let mut tracker = BackgroundTracker::default();
        let mut last_active = None;

        // Initial poll fails to fetch history tail -> must keep initialized=false, set History
        // error domain, and NOT advance cursor/offset.
        poll_step(
            &mut tracker,
            &make_polled_sync("c1", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Err("connection reset")),
            &mut last_active,
        );
        assert!(!tracker.initialized);
        assert_eq!(tracker.history_offset, 0);
        assert_eq!(tracker.last_raw_index, None);
        assert_eq!(tracker.last_cursor, "");
        let err_summary = tracker.activity.summary(0, 0, None);
        assert!(err_summary
            .error_domains
            .history
            .as_deref()
            .is_some_and(|m| m.contains("connection reset")));
        assert!(!err_summary.unread_completion);

        // Retry succeeds with historical completed turns -> seeds baseline cleanly, clears
        // History error, marks initialized=true, and does NOT falsely mark old turns unread!
        let baseline_tail = make_history_tail(
            vec![
                user_history_item(0, "old-t1"),
                outcome_history_item(1, "old-t1", "completed"),
            ],
            2,
        );
        poll_step(
            &mut tracker,
            &make_polled_sync("c1", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&baseline_tail)),
            &mut last_active,
        );
        assert!(tracker.initialized);
        assert_eq!(tracker.history_offset, 2);
        assert_eq!(tracker.last_raw_index, Some(1));
        assert_eq!(tracker.last_cursor, "c1");
        let recovered = tracker.activity.summary(0, 0, None);
        assert_eq!(recovered.error_domains.history, None);
        assert!(!recovered.unread_completion);
        assert!(!recovered.unread_error);
    }

    #[test]
    fn polled_private_outcome_waits_for_complete_tail_and_preserves_cancellation() {
        let mut tracker = BackgroundTracker::default();
        let mut last = None;
        let mut busy = make_polled_sync("c1", Some(("t1", 1, "streaming")), 0);
        busy.turn.as_mut().unwrap().cancel_requested = true;
        busy.history.total_items = 1;
        let start = make_history_tail(vec![user_history_item(0, "t1")], 1);
        poll_step(&mut tracker, &busy, &make_polled_state(true, Value::Null), Some(Ok(&start)), &mut last);
        let mut idle = make_polled_sync("c2", Some(("t1", 1, "idle")), 0);
        idle.history.total_items = 1;
        let state = make_polled_state(false, Value::Null);
        let mut truncated = make_history_tail(vec![], 1);
        truncated.pages[0].value.truncated = true;
        for tail in [None, Some(Err("offline")), Some(Ok(&truncated))] {
            poll_step(&mut tracker, &idle, &state, tail, &mut last);
            assert!(tracker.activity.turn_in_flight());
            assert_eq!(tracker.last_cursor, "c1");
        }
        poll_step(&mut tracker, &idle, &state, Some(Ok(&make_history_tail(vec![], 1))), &mut last);
        assert!(tracker.activity.is_turn_finalized("t1"));
        assert!(!tracker.activity.turn_in_flight());
        assert!(!tracker.activity.unread_completion());
        assert!(!tracker.activity.unread_error());
        assert_eq!(tracker.last_cursor, "c2");
    }

    #[test]
    fn initial_idle_history_with_sparse_raw_indices_is_already_read() {
        let mut tracker = BackgroundTracker::default();
        let mut idle = make_polled_sync("c1", None, 0);
        idle.history.total_items = 1;
        let tail = make_history_tail(vec![user_history_item(7, "old")], 1);
        poll_step(&mut tracker, &idle, &make_polled_state(false, Value::Null), Some(Ok(&tail)), &mut None);
        assert!(tracker.activity.is_turn_finalized("old"));
        assert!(!tracker.activity.unread_completion());
    }

    #[test]
    fn polled_activity_incomplete_history_tail_resumes_cursor_without_stranding_mid_turn() {
        let mut tracker = BackgroundTracker::default();
        let mut last_active = None;
        let init_tail = make_history_tail(vec![], 0);
        poll_step(
            &mut tracker,
            &make_polled_sync("c0", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&init_tail)),
            &mut last_active,
        );

        // Page 1 ends mid-turn (has UserMessage for t1, while TurnOutcomeV1 is on next page)
        // and `/sync` is already idle. Must advance resumable scan cursor (`history_offset`)
        // without marking pending or advancing `last_cursor`, and flag `history_tail_incomplete`.
        let mut partial_tail = make_history_tail(vec![user_history_item(0, "t1")], 2);
        partial_tail.next_page = Some("page-2-token".to_string());
        poll_step(
            &mut tracker,
            &make_polled_sync("c1", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&partial_tail)),
            &mut last_active,
        );
        assert!(tracker.history_tail_incomplete);
        assert!(!tracker.activity.is_outcome_pending());
        assert_eq!(tracker.history_offset, 1);
        assert_eq!(tracker.last_raw_index, Some(0));
        assert_eq!(tracker.last_cursor, "c0");

        // Page 2 delivers the terminal outcome and completes the tail -> reconciles cleanly!
        let final_tail = make_history_tail(vec![outcome_history_item(1, "t1", "completed")], 2);
        poll_step(
            &mut tracker,
            &make_polled_sync("c1", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&final_tail)),
            &mut last_active,
        );
        assert!(!tracker.history_tail_incomplete);
        assert!(!tracker.activity.is_outcome_pending());
        assert!(!tracker.activity.turn_in_flight());
        assert!(tracker.activity.summary(0, 0, None).unread_completion);
        assert_eq!(tracker.history_offset, 2);
        assert_eq!(tracker.last_raw_index, Some(1));
        assert_eq!(tracker.last_cursor, "c1");
    }

    #[tokio::test]
    async fn older_resync_retry_cannot_steal_slot_from_newer_rewind_retry_during_backoff() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-resync-vs-rewind-backoff-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let session_id = "0simresyncrewind";
        let session_key = format!("local:{session_id}");

        let handle1 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Daemon 1"),
        )
        .await
        .expect("start handle1");
        handle1
            .write_session_files(&sessions_v1)
            .expect("write handle1 files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let sub1 = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(sub1["ok"], json!(true), "sub1 failed: {sub1}");

        let mut events_rx = core.subscribe();

        // Attempt 0 is Resync's initial attempt after handle2 registration -> fails transiently
        // so Resync enters 100ms backoff. Attempts 1 and 2 are Rewind's first two attempts ->
        // fail transiently (100ms + 200ms backoff) so Resync's backoff wakes up while Rewind
        // has a vacant slot. Attempt 3 succeeds for Rewind.
        let attempts = Arc::new(AtomicUsize::new(0));
        let (resync_failed_tx, resync_failed_rx) = tokio::sync::oneshot::channel::<()>();
        let resync_failed_tx = Arc::new(StdMutex::new(Some(resync_failed_tx)));
        let attempts_hook = Arc::clone(&attempts);
        let key_hook = session_key.clone();
        *core
            .inner
            .test_subscribe_before_connect
            .lock()
            .expect("hook lock") = Some(Arc::new(move |key: &str, _gen: u64| {
            if key != key_hook {
                return Ok(());
            }
            let n = attempts_hook.fetch_add(1, AtomicOrdering::SeqCst);
            if n == 0 {
                if let Some(tx) = resync_failed_tx.lock().expect("tx lock").take() {
                    let _ = tx.send(());
                }
                return Err(RpcError {
                    code: "transient_resync_error".to_string(),
                    message: "simulated transient resync failure".to_string(),
                    http_status: None,
                    retryable: Some(true),
                    raw: None,
                });
            }
            if n <= 2 {
                return Err(RpcError {
                    code: "transient_rewind_error".to_string(),
                    message: "simulated transient rewind failure".to_string(),
                    http_status: None,
                    retryable: Some(true),
                    raw: None,
                });
            }
            Ok(())
        }));

        // Start replacement daemon 2 and register it so Resync auto-resubscribe starts.
        let handle2 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Daemon 2"),
        )
        .await
        .expect("start handle2");
        handle2
            .write_session_files(&sessions_v1)
            .expect("write handle2 files");
        let discovered2 = core
            .inner
            .local
            .discover_active_and_tracked(&HashSet::from([session_id.to_string()]))
            .await
            .expect("discover handle2")
            .into_iter()
            .find(|s| s.session_id() == session_id)
            .expect("handle2 found");

        register_session(&core.inner, runtime_from_local(discovered2))
            .await
            .expect("register handle2");

        // Wait until Resync attempt 1 has failed and entered backoff.
        tokio::time::timeout(Duration::from_secs(3), resync_failed_rx)
            .await
            .expect("timed out waiting for resync failure")
            .expect("resync_failed_tx dropped");

        // Immediately invoke rewind while Resync is in backoff. Rewind claims the slot,
        // enters backoff on its first two transient failures, and must not lose the slot
        // when the older Resync retry wakes up during Rewind's backoff.
        let rewind_res = core
            .rpc(json!({
                "type": "rewind_session",
                "session_key": session_key,
                "domains": ["conversation"],
            }))
            .await;
        assert_eq!(rewind_res["ok"], json!(true), "rewind failed: {rewind_res}");
        assert!(
            rewind_res["data"]["daemon_epoch"].is_string()
                && rewind_res["data"]["cursor"].is_string(),
            "rewind must complete with a live snapshot rather than losing the slot to older Resync: {rewind_res}"
        );
        assert_eq!(
            attempts.load(AtomicOrdering::SeqCst),
            4,
            "expected 1 Resync attempt + 3 Rewind attempts (older Resync retry must exit cleanly)"
        );

        let mut saw_rewind_replace = false;
        let mut saw_resync_replace = false;
        let drain_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < drain_deadline {
            match tokio::time::timeout(Duration::from_millis(100), events_rx.recv()).await {
                Ok(Ok(ev))
                    if ev["type"] == json!("session_snapshot_replaced")
                        && ev["session_key"] == json!(session_key) =>
                {
                    if ev["reason"] == json!("rewind") {
                        saw_rewind_replace = true;
                        break;
                    }
                    if ev["reason"] == json!("resync") {
                        saw_resync_replace = true;
                    }
                }
                Ok(Ok(_)) => continue,
                _ => break,
            }
        }
        assert!(
            saw_rewind_replace && !saw_resync_replace,
            "expected Rewind replacement event without Resync stealing the slot (saw_rewind={saw_rewind_replace}, saw_resync={saw_resync_replace})"
        );

        drop(core);
        handle1.shutdown().await;
        handle2.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn rewind_does_not_tear_down_replacement_daemon_subscription_arriving_during_rpc() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-rewind-replacement-daemon-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let session_id = "0simrewindreplace";
        let session_key = format!("local:{session_id}");

        let handle1 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Daemon 1"),
        )
        .await
        .expect("start handle1");
        handle1
            .write_session_files(&sessions_v1)
            .expect("write handle1 files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let sub1 = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(sub1["ok"], json!(true), "sub1 failed: {sub1}");
        let gen1 = core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(&session_key)
            .expect("gen1");
        let identity1 = core
            .inner
            .fleet
            .lock()
            .await
            .session_identity(&session_key)
            .expect("identity1");

        // Pause rewind after its daemon RPC and search-index invalidation, right before
        // post-RPC subscription validation/invalidation.
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
        let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
        *core
            .inner
            .test_rewind_after_invalidate
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str| {
            let entered_tx = Arc::clone(&entered_tx);
            let release_rx = Arc::clone(&release_rx);
            Box::pin(async move {
                if let Some(tx) = entered_tx.lock().expect("entered lock").take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().await.take() {
                    let _ = rx.await;
                }
            })
        }));

        let core_for_rewind = Arc::clone(&core);
        let key_for_rewind = session_key.clone();
        let rewind_task = tokio::spawn(async move {
            core_for_rewind
                .rpc(json!({
                    "type": "rewind_session",
                    "session_key": key_for_rewind,
                    "domains": ["conversation"],
                }))
                .await
        });

        tokio::time::timeout(Duration::from_secs(3), entered_rx)
            .await
            .expect("rewind did not reach post-RPC hook")
            .expect("entered_tx dropped");

        // While rewind is in flight, a replacement daemon arrives and auto-resubscribes.
        let handle2 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Daemon 2"),
        )
        .await
        .expect("start handle2");
        handle2
            .write_session_files(&sessions_v1)
            .expect("write handle2 files");
        let discovered2 = core
            .inner
            .local
            .discover_active_and_tracked(&HashSet::from([session_id.to_string()]))
            .await
            .expect("discover handle2")
            .into_iter()
            .find(|s| s.session_id() == session_id)
            .expect("handle2 found");

        register_session(&core.inner, runtime_from_local(discovered2))
            .await
            .expect("register handle2");

        let identity2 = core
            .inner
            .fleet
            .lock()
            .await
            .session_identity(&session_key)
            .expect("identity2");
        assert_ne!(identity2, identity1, "replacement daemon must change SessionIdentity");

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let gen2 = loop {
            let active = core
                .inner
                .subscriptions
                .lock()
                .expect("subs lock")
                .active_generation(&session_key);
            if let Some(g) = active.filter(|g| *g > gen1) {
                break g;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "replacement daemon subscription did not become active"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        };

        // Release stale rewind and verify it does NOT tear down handle2's active subscription.
        let _ = release_tx.send(());
        let rewind_res = tokio::time::timeout(Duration::from_secs(5), rewind_task)
            .await
            .expect("rewind task timed out")
            .expect("rewind task join");
        assert_eq!(rewind_res["ok"], json!(true), "rewind failed: {rewind_res}");

        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert_eq!(
                subs.active_generation(&session_key),
                Some(gen2),
                "stale rewind must not tear down or supersede replacement daemon subscription"
            );
            assert!(
                subs.has_subscription_intent(&session_key),
                "stale rewind must preserve subscription intent"
            );
            assert_eq!(
                subs.client_owner_record(&session_key),
                Some(ClientOwnershipRecord {
                    owner: ClientSubscriptionOwner {
                        client_epoch: 1,
                        generation: 1,
                    },
                    state: ClientOwnershipState::Acquired,
                })
            );
        }

        drop(core);
        handle1.shutdown().await;
        handle2.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn rewind_rebuilds_reused_subscriber_after_client_owner_change() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-rewind-owner-reuse-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let session_id = "0simrewindreuse";
        let session_key = format!("local:{session_id}");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Rewind owner reuse")
                .with_seeded_turn(
                    "first prompt",
                    pt_sim::ScriptedTurn::default().with_prose("first reply"),
                )
                .with_seeded_turn(
                    "second prompt",
                    pt_sim::ScriptedTurn::default().with_prose("second reply"),
                ),
        )
        .await
        .expect("start simulator");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Arc::new(
            Core::with_options(CoreOptions {
                app_mode: AppMode::Desktop,
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
                ..CoreOptions::default()
            })
            .await
            .expect("create core"),
        );

        let mut events_rx = core.subscribe();

        // Owner (1, 1) subscribes and observes both turns.
        let sub1 = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(sub1["ok"], json!(true), "sub1 failed: {sub1}");
        assert!(
            sub1["data"].to_string().contains("second prompt"),
            "initial snapshot should contain second prompt: {sub1}"
        );
        let gen1 = core
            .inner
            .subscriptions
            .lock()
            .expect("subs lock")
            .active_generation(&session_key)
            .expect("gen1 should be active");

        // Pause rewind after its daemon RPC and search-index invalidation, right before
        // post-RPC subscription validation/invalidation.
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
        let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
        *core
            .inner
            .test_rewind_after_invalidate
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str| {
            let entered_tx = Arc::clone(&entered_tx);
            let release_rx = Arc::clone(&release_rx);
            Box::pin(async move {
                if let Some(tx) = entered_tx.lock().expect("entered lock").take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release_rx.lock().await.take() {
                    let _ = rx.await;
                }
            })
        }));

        let core_for_rewind = Arc::clone(&core);
        let key_for_rewind = session_key.clone();
        let rewind_task = tokio::spawn(async move {
            core_for_rewind
                .rpc(json!({
                    "type": "rewind_session",
                    "session_key": key_for_rewind,
                    "to_message_index": 2,
                    "domains": ["conversation"],
                }))
                .await
        });

        tokio::time::timeout(Duration::from_secs(3), entered_rx)
            .await
            .expect("rewind did not reach post-RPC hook")
            .expect("entered_tx dropped");

        // While rewind is in flight, a newer client owner (2, 1) subscribes and reuses the
        // pre-rewind active subscriber (same daemon identity and same backend generation).
        let sub2 = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 2,
                "generation": 1,
            }))
            .await;
        assert_eq!(sub2["ok"], json!(true), "sub2 failed: {sub2}");
        assert!(
            sub2["data"].to_string().contains("second prompt"),
            "reused subscriber during rewind still holds stale pre-rewind history: {sub2}"
        );
        {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert_eq!(
                subs.active_generation(&session_key),
                Some(gen1),
                "sub2 should reuse pre-rewind subscriber without advancing backend generation"
            );
            assert_eq!(
                subs.client_owner_record(&session_key),
                Some(ClientOwnershipRecord {
                    owner: ClientSubscriptionOwner {
                        client_epoch: 2,
                        generation: 1,
                    },
                    state: ClientOwnershipState::Acquired,
                })
            );
        }

        // Release rewind and verify it rebuilds the subscriber under the new owner (2, 1)
        // with SnapshotReplaceReason::Rewind and delivers post-rewind history.
        let _ = release_tx.send(());
        let rewind_res = tokio::time::timeout(Duration::from_secs(5), rewind_task)
            .await
            .expect("rewind task timed out")
            .expect("rewind task join");
        assert_eq!(rewind_res["ok"], json!(true), "rewind failed: {rewind_res}");
        let rewind_json = rewind_res["data"].to_string();
        assert!(
            rewind_json.contains("first prompt") && !rewind_json.contains("second prompt"),
            "rewind response must contain post-rewind history: {rewind_res}"
        );

        let gen_after = {
            let subs = core.inner.subscriptions.lock().expect("subs lock");
            assert_eq!(
                subs.client_owner_record(&session_key),
                Some(ClientOwnershipRecord {
                    owner: ClientSubscriptionOwner {
                        client_epoch: 2,
                        generation: 1,
                    },
                    state: ClientOwnershipState::Acquired,
                }),
                "rewind rebuild must preserve the current client owner"
            );
            subs.active_generation(&session_key)
                .expect("rebuilt subscriber should be active")
        };
        assert!(
            gen_after > gen1,
            "rewind must rebuild reused subscriber and advance generation (gen1={gen1}, gen_after={gen_after})"
        );

        // Verify SnapshotReplaceReason::Rewind event was emitted with post-rewind history.
        let mut saw_rewind_event = false;
        let drain_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < drain_deadline {
            match tokio::time::timeout(Duration::from_millis(100), events_rx.recv()).await {
                Ok(Ok(ev))
                    if ev["type"] == json!("session_snapshot_replaced")
                        && ev["session_key"] == json!(session_key)
                        && ev["reason"] == json!("rewind") =>
                {
                    let snap_json = ev["snapshot"].to_string();
                    assert!(
                        snap_json.contains("first prompt") && !snap_json.contains("second prompt"),
                        "rewind replacement event must carry post-rewind history: {ev}"
                    );
                    saw_rewind_event = true;
                    break;
                }
                Ok(Ok(_)) => continue,
                _ => break,
            }
        }
        assert!(
            saw_rewind_event,
            "expected SessionSnapshotReplaced with SnapshotReplaceReason::Rewind"
        );

        // Re-subscribing with the current owner reuses the rebuilt post-rewind subscriber.
        let sub_after = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 2,
                "generation": 1,
            }))
            .await;
        assert_eq!(sub_after["ok"], json!(true), "sub_after failed: {sub_after}");
        let sub_after_json = sub_after["data"].to_string();
        assert!(
            sub_after_json.contains("first prompt") && !sub_after_json.contains("second prompt"),
            "active subscriber must serve post-rewind history to new owner: {sub_after}"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn subscribe_handoff_preserves_poller_active_turn_completion_and_turn_error() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-subscribe-handoff-activity-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let session_id = "0simhandoffact";
        let session_key = format!("local:{session_id}");
        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Handoff activity"),
        )
        .await
        .expect("start sim");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Core::with_options(CoreOptions {
            app_mode: AppMode::Desktop,
            state_dir_override: Some(state_dir),
            polytoken_data_dir_override: Some(data_dir),
            polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
            ..CoreOptions::default()
        })
        .await
        .expect("core");
        let _ = core.rpc(json!({ "type": "bootstrap" })).await;

        let parse_item = |v: Value| -> pt_wire::PublicHistoryItemV1 {
            serde_json::from_value(v).expect("PublicHistoryItemV1")
        };

        // Case 1: Background poller saw turn `t1` active; before subscribe fetches baseline,
        // `t1` finishes in history. Handoff must reconcile the poller's activity machine and
        // mark unread_completion rather than swallowing the completion.
        let mut tracker = BackgroundTracker {
            initialized: true,
            ..BackgroundTracker::default()
        };
        tracker.activity.apply(ActivityTransition::SeedBaseline {
            finalized_turn_ids: vec![],
            active_turn_id: Some("t1".into()),
            anonymous_turn_in_flight: false,
            systemic_error: None,
        });
        {
            let mut fleet = core.inner.fleet.lock().await;
            fleet.bg_trackers.insert(session_key.clone(), tracker);
        }
        handle.controller().set_history(vec![
            parse_item(user_history_item(0, "t1")),
            parse_item(outcome_history_item(1, "t1", "completed")),
        ]);

        let sub_res = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(sub_res["ok"], json!(true), "subscribe failed: {sub_res}");
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get(&session_key).expect("session runtime");
            assert!(
                !rt.summary.activity.turn_in_flight,
                "t1 completed during handoff"
            );
            assert!(
                rt.summary.activity.unread_completion,
                "completion during handoff must not be swallowed"
            );
        }

        // Unsubscribe so we can test Case 2 (existing turn error preserved across handoff).
        let unsub = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(unsub["ok"], json!(true), "unsubscribe failed: {unsub}");

        // Case 2: Background poller holds a turn failure for finalized `t2`.
        // Subscribing must preserve the turn error and unread_error flag.
        let mut err_tracker = BackgroundTracker {
            initialized: true,
            ..BackgroundTracker::default()
        };
        err_tracker
            .activity
            .apply(ActivityTransition::SeedBaseline {
                finalized_turn_ids: vec!["t1".into()],
                active_turn_id: Some("t2".into()),
                anonymous_turn_in_flight: false,
                systemic_error: None,
            });
        err_tracker.activity.apply(ActivityTransition::TurnOutcome {
            turn_id: "t2".into(),
            outcome: pt_client::TurnOutcomeClass::Failed {
                message: "Tool boom".into(),
            },
        });
        {
            let mut fleet = core.inner.fleet.lock().await;
            fleet.bg_trackers.insert(session_key.clone(), err_tracker);
        }
        handle.controller().set_history(vec![
            parse_item(user_history_item(0, "t1")),
            parse_item(outcome_history_item(1, "t1", "completed")),
            parse_item(user_history_item(2, "t2")),
            parse_item(outcome_history_item(3, "t2", "failed")),
        ]);

        let sub_res2 = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 2,
            }))
            .await;
        assert_eq!(sub_res2["ok"], json!(true), "subscribe2 failed: {sub_res2}");
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get(&session_key).expect("session runtime");
            assert!(!rt.summary.activity.turn_in_flight);
            assert_eq!(
                rt.summary.activity.error_domains.turn.as_deref(),
                Some("Tool boom"),
                "existing poller turn failure must be preserved on subscribe handoff"
            );
            assert!(rt.summary.activity.unread_error);
        }

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn polled_initial_anonymous_in_flight_turn_does_not_finalize_unresolved_prompt() {
        let mut tracker = BackgroundTracker::default();
        let mut last_active = None;
        let init_tail = make_history_tail(
            vec![
                user_history_item(0, "t1"),
                outcome_history_item(1, "t1", "completed"),
                user_history_item(2, "t2"),
            ],
            3,
        );
        poll_step(
            &mut tracker,
            &make_polled_sync("c0", None, 0),
            &make_polled_state(true, Value::Null),
            Some(Ok(&init_tail)),
            &mut last_active,
        );
        assert!(tracker.initialized);
        assert!(tracker.activity.turn_in_flight());
        assert!(tracker.activity.is_turn_finalized("t1"));
        assert!(
            !tracker.activity.is_turn_finalized("t2"),
            "unresolved candidate t2 must not be finalized while anonymous turn is in flight"
        );

        let settle_tail = make_history_tail(vec![outcome_history_item(3, "t2", "completed")], 4);
        poll_step(
            &mut tracker,
            &make_polled_sync("c1", None, 0),
            &make_polled_state(false, Value::Null),
            Some(Ok(&settle_tail)),
            &mut last_active,
        );
        let summary = tracker.activity.summary(0, 0, None);
        assert!(!summary.turn_in_flight);
        assert!(!tracker.activity.is_outcome_pending());
        assert!(summary.unread_completion);
        assert!(tracker.activity.is_turn_finalized("t2"));
    }

    #[test]
    fn polled_initial_resumed_scan_does_not_resurrect_turn_finalized_in_earlier_partial_batch() {
        let mut tracker = BackgroundTracker::default();
        let mut last_active = None;

        // Batch 1 is incomplete and confirms turn `t1` with a TurnOutcomeV1.
        let mut partial_tail = make_history_tail(
            vec![
                user_history_item(0, "t1"),
                outcome_history_item(1, "t1", "completed"),
            ],
            4,
        );
        partial_tail.next_page = Some("page-2".to_string());
        poll_step(
            &mut tracker,
            &make_polled_sync("c0", Some(("t1", 1, "streaming")), 1),
            &make_polled_state(true, Value::Null),
            Some(Ok(&partial_tail)),
            &mut last_active,
        );
        assert!(!tracker.initialized);
        assert!(tracker.history_tail_incomplete);
        assert!(tracker.activity.is_turn_finalized("t1"));
        assert!(!tracker.activity.turn_in_flight());

        // Batch 2 finishes the initial scan without repeating `t1`'s outcome, while /sync still
        // reports `t1` as the live turn. SeedBaseline must not resurrect `t1`.
        let final_tail = make_history_tail(
            vec![
                user_history_item(2, "t2"),
                outcome_history_item(3, "t2", "completed"),
            ],
            4,
        );
        poll_step(
            &mut tracker,
            &make_polled_sync("c1", Some(("t1", 1, "streaming")), 1),
            &make_polled_state(true, Value::Null),
            Some(Ok(&final_tail)),
            &mut last_active,
        );
        assert!(tracker.initialized);
        assert!(!tracker.history_tail_incomplete);
        assert!(
            tracker.activity.is_turn_finalized("t1"),
            "turn finalized in earlier partial batch must remain finalized"
        );
        assert!(
            !tracker.activity.turn_in_flight(),
            "resumed initial scan must not resurrect a previously finalized turn"
        );
    }

    #[tokio::test]
    async fn load_older_history_rpc_serves_reduced_turns_without_daemon_calls_and_rejects_stale_cursor() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-older-history-{}",
            uuid::Uuid::new_v4()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let session_id = "0older-rpc";
        let session_key = format!("local:{session_id}");
        let mut cfg = pt_sim::SimConfig::new()
            .with_session_id(session_id)
            .with_project_path(project_dir.to_string_lossy())
            .with_history_page_item_limit(4);
        // Seed 55 turns so the default 50-turn snapshot window leaves 5 older turns.
        for idx in 1..=55 {
            cfg = cfg.with_seeded_turn(
                format!("prompt {idx}"),
                pt_sim::ScriptedTurn::new().with_prose(format!("answer {idx}")),
            );
        }
        let sim = pt_sim::SimDaemon::start(cfg).await.expect("start sim");
        sim.write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Core::with_options(CoreOptions {
            app_mode: AppMode::Desktop,
            state_dir_override: Some(state_dir),
            polytoken_data_dir_override: Some(data_dir),
            polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
            ..CoreOptions::default()
        })
        .await
        .expect("create core");

        let sub_resp = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(sub_resp["ok"], json!(true), "subscribe failed: {sub_resp}");
        let snapshot: SessionViewSnapshot =
            serde_json::from_value(sub_resp["data"].clone()).expect("decode snapshot");
        assert!(snapshot.has_older_history);
        let token = snapshot
            .oldest_history_token
            .clone()
            .expect("expected local generation-scoped token");
        let visible_turn_indices: Vec<Option<u64>> = snapshot
            .transcript
            .iter()
            .filter_map(|i| match i {
                pt_bridge::TranscriptItem::Turn(t) => Some(t.turn_index),
                _ => None,
            })
            .collect();
        assert_eq!(visible_turn_indices.len(), pt_client::DEFAULT_SNAPSHOT_WINDOW_TURNS);
        assert_eq!(visible_turn_indices.first().copied(), Some(Some(5)));
        assert_eq!(visible_turn_indices.last().copied(), Some(Some(54)));

        // Expire all daemon checkpoints to prove LoadOlderHistory makes NO daemon call.
        sim.controller().expire_history_checkpoints();
        let older_resp = core
            .rpc(json!({
                "type": "load_older_history",
                "session_key": session_key,
                "before_token": token,
            }))
            .await;
        assert_eq!(older_resp["ok"], json!(true), "load_older_history failed: {older_resp}");
        let older: pt_bridge::LoadOlderHistoryResponse =
            serde_json::from_value(older_resp["data"].clone()).expect("decode older response");
        let prepended_turns: Vec<(Option<u64>, &str)> = older
            .prepended_items
            .iter()
            .filter_map(|item| match item {
                pt_bridge::TranscriptItem::Turn(t) => {
                    t.user_prompt.as_ref().map(|p| (t.turn_index, p.text.as_str()))
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            prepended_turns,
            vec![
                (Some(0), "prompt 1"),
                (Some(1), "prompt 2"),
                (Some(2), "prompt 3"),
                (Some(3), "prompt 4"),
                (Some(4), "prompt 5"),
            ]
        );
        assert!(!older.has_older_history);
        assert_eq!(older.oldest_history_token, None);

        // Replaying the same cursor token must be idempotent rather than skipping turns.
        let replay_resp = core
            .rpc(json!({
                "type": "load_older_history",
                "session_key": session_key,
                "before_token": token,
            }))
            .await;
        assert_eq!(replay_resp["ok"], json!(true), "replayed load_older_history failed: {replay_resp}");
        let replay: pt_bridge::LoadOlderHistoryResponse =
            serde_json::from_value(replay_resp["data"].clone()).expect("decode replayed response");
        assert_eq!(replay, older);

        // A stale-generation cursor is rejected with stale_history_cursor.
        let stale_resp = core
            .rpc(json!({
                "type": "load_older_history",
                "session_key": session_key,
                "before_token": "w:999:5",
            }))
            .await;
        assert_eq!(stale_resp["ok"], json!(false));
        assert_eq!(stale_resp["error"]["code"], json!("stale_history_cursor"));

        sim.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn polled_history_tail_resumes_continuation_across_poll_cycles_without_stalling() {
        let config = pt_sim::SimConfig::new()
            .with_history_page_item_limit(2)
            .with_seeded_turn("turn 1", pt_sim::ScriptedTurn::new().with_final_prose("ans 1"))
            .with_seeded_turn("turn 2", pt_sim::ScriptedTurn::new().with_final_prose("ans 2"))
            .with_seeded_turn("turn 3", pt_sim::ScriptedTurn::new().with_final_prose("ans 3"));
        let sim = pt_sim::SimDaemon::start(config).await.expect("start sim");
        let sim_client = DaemonClient::new(
            sim.base_url(),
            pt_client::ZeroizingToken::new(sim.token().to_string()),
        );
        let sync = sim_client.get_sync().await.expect("sync").value;
        let state = sim_client.get_state().await.expect("state").value;
        let full_tail = pt_client::fetch_history_from(&sim_client, None, 20)
            .await
            .expect("full tail");
        let total_items = full_tail.item_count() as u64;
        assert!(
            full_tail.pages.len() >= 3,
            "expected at least 3 pages for multi-cycle resumption test"
        );

        // Proxy `/history` requests to record every `checkpoint` query parameter and inject
        // a 60ms delay so a 95ms poll budget completes 1 page per cycle before timing out.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind proxy");
        let proxy_addr = listener.local_addr().expect("proxy addr");
        let target_base = sim.base_url().to_string();
        let seen_checkpoints: Arc<std::sync::Mutex<Vec<String>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen_checkpoints_clone = seen_checkpoints.clone();
        let proxy_task = tokio::spawn(async move {
            let http = reqwest::Client::new();
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let http = http.clone();
                let target_base = target_base.clone();
                let seen_checkpoints = seen_checkpoints_clone.clone();
                tokio::spawn(async move {
                    use tokio::io::{AsyncReadExt, AsyncWriteExt};
                    let mut buf = vec![0u8; 8192];
                    let Ok(n) = stream.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let path_and_query = first_line.split_whitespace().nth(1).unwrap_or("/");
                    let auth = req
                        .lines()
                        .find_map(|l| {
                            l.strip_prefix("authorization: ")
                                .or_else(|| l.strip_prefix("Authorization: "))
                        })
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if let Some((_, query)) = path_and_query.split_once('?') {
                        for pair in query.split('&') {
                            if let Some(cp) = pair.strip_prefix("checkpoint=") {
                                seen_checkpoints.lock().unwrap().push(cp.to_string());
                            }
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(60)).await;
                    let url = format!("{target_base}{path_and_query}");
                    let mut builder = http.get(&url);
                    if !auth.is_empty() {
                        builder = builder.header("Authorization", auth);
                    }
                    let Ok(resp) = builder.send().await else {
                        return;
                    };
                    let status = resp.status();
                    let body = resp.bytes().await.unwrap_or_default();
                    let header = format!(
                        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        status.as_u16(),
                        status.canonical_reason().unwrap_or("OK"),
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes()).await;
                    let _ = stream.write_all(&body).await;
                });
            }
        });

        let proxy_client = DaemonClient::new(
            format!("http://{proxy_addr}"),
            pt_client::ZeroizingToken::new(sim.token().to_string()),
        );

        let mut tracker = BackgroundTracker::default();
        let mut last_active = None;
        let mut cycles = 0usize;
        while !tracker.initialized {
            cycles += 1;
            assert!(
                cycles <= 10,
                "poller stalled without completing history after {cycles} cycles"
            );
            let deadline = tokio::time::Instant::now() + Duration::from_millis(95);
            let fetched = fetch_polled_history_tail(
                &proxy_client,
                tracker.history_next_page.as_deref(),
                tracker.history_scan_offset,
                deadline,
            )
            .await;
            let tail_ref = fetched
                .result
                .as_ref()
                .map(|res| res.as_ref().map_err(String::as_str));
            apply_polled_activity_snapshot(
                &mut tracker,
                &sync,
                &state,
                fetched.effective_initial_offset,
                fetched.invalidate_continuation,
                tail_ref,
                &mut last_active,
            );
        }

        assert!(
            cycles >= 2,
            "test must span multiple poll cycles (completed in {cycles})"
        );
        assert!(!tracker.history_tail_incomplete);
        assert!(tracker.history_next_page.is_none());
        assert_eq!(tracker.history_scan_offset, 0);
        assert_eq!(tracker.history_offset, total_items);

        let checkpoints = seen_checkpoints.lock().unwrap().clone();
        assert_eq!(
            checkpoints.iter().filter(|cp| cp.as_str() == "fresh").count(),
            1,
            "subsequent poll cycles must resume saved continuation tokens instead of restarting from fresh: {checkpoints:?}"
        );

        proxy_task.abort();
        sim.shutdown().await;
    }

    #[tokio::test]
    async fn polled_history_tail_discards_accumulated_pages_and_offset_on_checkpoint_expiry() {
        let config = pt_sim::SimConfig::new()
            .with_history_page_item_limit(2)
            .with_seeded_turn("turn 1", pt_sim::ScriptedTurn::new().with_final_prose("ans 1"))
            .with_seeded_turn("turn 2", pt_sim::ScriptedTurn::new().with_final_prose("ans 2"))
            .with_seeded_turn("turn 3", pt_sim::ScriptedTurn::new().with_final_prose("ans 3"));
        let sim = pt_sim::SimDaemon::start(config).await.expect("start sim");
        let client = DaemonClient::new(
            sim.base_url(),
            pt_client::ZeroizingToken::new(sim.token().to_string()),
        );
        let sync = client.get_sync().await.expect("sync").value;
        let state = client.get_state().await.expect("state").value;

        let baseline = pt_client::fetch_history_from(&client, None, 20)
            .await
            .expect("baseline");
        let expected_indices: Vec<u64> = baseline.items().map(|i| i.raw_index).collect();
        let total_items = expected_indices.len() as u64;
        assert!(baseline.pages.len() >= 3);

        // 1. Mid-poll expiry between pages: page 1 succeeds, page 2 hits 410 checkpoint_expired
        // and restarts from fresh. Previously accumulated pages from page 1 must be discarded so
        // the combined tail has exact length and no dupes.
        sim.controller().expire_next_history_continuations(1);
        let mid_poll = fetch_polled_history_tail(
            &client,
            None,
            0,
            tokio::time::Instant::now() + Duration::from_secs(5),
        )
        .await;
        assert_eq!(mid_poll.effective_initial_offset, 0);
        let mid_tail = mid_poll
            .result
            .expect("mid-poll result")
            .expect("mid-poll ok");
        assert!(mid_tail.is_complete());
        assert!(mid_tail.restarted_from_fresh);
        let mid_indices: Vec<u64> = mid_tail.items().map(|i| i.raw_index).collect();
        assert_eq!(
            mid_indices, expected_indices,
            "mid-poll checkpoint restart must discard prior accumulated pages"
        );

        // 2. Cross-poll expiry when resuming a saved continuation token: Cycle 1 fetches 1 page
        // and records checkpoint-scoped progress; Cycle 2 hits 410 and restarts from fresh,
        // resetting `effective_initial_offset` to 0 so `history_offset` is not inflated.
        let mut tracker = BackgroundTracker::default();
        let mut last_active = None;
        let page1 = pt_client::fetch_history_from(&client, None, 1)
            .await
            .expect("page 1");
        assert!(!page1.is_complete());
        apply_polled_activity_snapshot(
            &mut tracker,
            &sync,
            &state,
            0,
            false,
            Some(Ok(&page1)),
            &mut last_active,
        );
        assert!(tracker.history_tail_incomplete);
        assert!(tracker.history_next_page.is_some());
        assert_eq!(tracker.history_scan_offset, page1.item_count() as u64);

        sim.controller().expire_next_history_continuations(1);
        let resumed = fetch_polled_history_tail(
            &client,
            tracker.history_next_page.as_deref(),
            tracker.history_scan_offset,
            tokio::time::Instant::now() + Duration::from_secs(5),
        )
        .await;
        assert_eq!(
            resumed.effective_initial_offset, 0,
            "cross-poll checkpoint expiry must reset checkpoint-relative offset to 0"
        );
        let resumed_tail = resumed
            .result
            .as_ref()
            .expect("resumed result")
            .as_ref()
            .expect("resumed ok");
        assert!(resumed_tail.restarted_from_fresh);
        assert_eq!(resumed_tail.item_count() as u64, total_items);

        apply_polled_activity_snapshot(
            &mut tracker,
            &sync,
            &state,
            resumed.effective_initial_offset,
            resumed.invalidate_continuation,
            resumed
                .result
                .as_ref()
                .map(|res| res.as_ref().map_err(String::as_str)),
            &mut last_active,
        );
        assert!(tracker.initialized);
        assert!(!tracker.history_tail_incomplete);
        assert!(tracker.history_next_page.is_none());
        assert_eq!(tracker.history_scan_offset, 0);
        assert_eq!(
            tracker.history_offset, total_items,
            "history_offset must not be inflated by pre-expiry checkpoint progress"
        );

        sim.shutdown().await;
    }

    #[test]
    fn polled_history_completed_older_checkpoint_does_not_hide_newer_turns() {
        let make_sync = |cursor: &str, total_items: u64| {
            let mut sync = make_polled_sync(cursor, None, 0);
            sync.history.total_items = total_items;
            sync
        };
        let state = make_polled_state(false, Value::Null);

        // Case A: Initialized tracker resuming an older checkpoint whose total_items (4)
        // is behind sync.history.total_items (6) because a newer turn finished mid-scan.
        let mut tracker = BackgroundTracker::default();
        let mut last_active = None;
        let init_tail = make_history_tail(
            vec![
                user_history_item(0, "t1"),
                outcome_history_item(1, "t1", "succeeded"),
            ],
            2,
        );
        apply_polled_activity_snapshot(
            &mut tracker,
            &make_sync("c1", 2),
            &state,
            0,
            false,
            Some(Ok(&init_tail)),
            &mut last_active,
        );
        assert!(tracker.initialized);
        assert_eq!(tracker.last_cursor, "c1");
        assert_eq!(tracker.last_raw_index, Some(1));

        // Poll 1 starts a 2-page checkpoint at total_items = 4.
        let mut cp_page1 = make_history_tail(
            vec![
                user_history_item(0, "t1"),
                outcome_history_item(1, "t1", "succeeded"),
            ],
            4,
        );
        cp_page1.next_page = Some("tok-p2".to_string());
        apply_polled_activity_snapshot(
            &mut tracker,
            &make_sync("c2", 4),
            &state,
            0,
            false,
            Some(Ok(&cp_page1)),
            &mut last_active,
        );
        assert!(tracker.history_tail_incomplete);
        assert_eq!(tracker.history_next_page.as_deref(), Some("tok-p2"));
        assert_eq!(tracker.history_scan_total_items, Some(4));

        // Before Poll 2, turn t3 completes so sync now reports cursor "c3" and total_items = 6.
        // Poll 2 finishes the older checkpoint (next_page = None, total_items = 4).
        let cp_page2 = make_history_tail(
            vec![
                user_history_item(2, "t2"),
                outcome_history_item(3, "t2", "succeeded"),
            ],
            4,
        );
        let scan_offset = tracker.history_scan_offset;
        apply_polled_activity_snapshot(
            &mut tracker,
            &make_sync("c3", 6),
            &state,
            scan_offset,
            false,
            Some(Ok(&cp_page2)),
            &mut last_active,
        );
        assert!(
            tracker.history_tail_incomplete,
            "completing an older checkpoint behind sync.history.total_items must stay incomplete"
        );
        assert!(
            tracker.history_next_page.is_none(),
            "exhausted older checkpoint token must be cleared to schedule a fresh catch-up scan"
        );
        assert_eq!(
            tracker.last_cursor, "c1",
            "last_cursor must not advance to c3 until newer turns are processed"
        );
        assert!(!tracker.activity.is_turn_finalized("t3"));

        // Poll 3 starts a fresh scan covering all 6 items including t3.
        let fresh_tail = make_history_tail(
            vec![
                user_history_item(0, "t1"),
                outcome_history_item(1, "t1", "succeeded"),
                user_history_item(2, "t2"),
                outcome_history_item(3, "t2", "succeeded"),
                user_history_item(4, "t3"),
                outcome_history_item(5, "t3", "succeeded"),
            ],
            6,
        );
        apply_polled_activity_snapshot(
            &mut tracker,
            &make_sync("c3", 6),
            &state,
            0,
            false,
            Some(Ok(&fresh_tail)),
            &mut last_active,
        );
        assert!(!tracker.history_tail_incomplete);
        assert_eq!(tracker.last_cursor, "c3");
        assert!(tracker.activity.is_turn_finalized("t3"));
        assert!(tracker.activity.unread_completion());

        // Case B: Uninitialized tracker finishing an older checkpoint behind sync.history.total_items
        // must lock in the original baseline boundary (initialized = true, history_tail_incomplete = true,
        // last_cursor empty) so turns completed during acquisition go through TurnOutcome reconciliation
        // and produce unread notifications rather than being silently absorbed into SeedBaseline.
        let mut uninit = BackgroundTracker::default();
        let older_tail = make_history_tail(
            vec![
                user_history_item(0, "t1"),
                outcome_history_item(1, "t1", "succeeded"),
                user_history_item(2, "t2"),
            ],
            3,
        );
        apply_polled_activity_snapshot(
            &mut uninit,
            &make_sync("c2", 6),
            &state,
            0,
            false,
            Some(Ok(&older_tail)),
            &mut last_active,
        );
        assert!(
            uninit.initialized,
            "completing the initial checkpoint itself must lock in the baseline boundary"
        );
        assert!(uninit.history_tail_incomplete);
        assert!(uninit.history_next_page.is_none());
        assert!(uninit.last_cursor.is_empty());
        assert!(uninit.activity.is_turn_finalized("t1"));
        assert!(
            !uninit.activity.is_turn_finalized("t2"),
            "in-flight turn without TurnOutcomeV1 in older checkpoint must not be swallowed"
        );
        assert!(
            !uninit.activity.unread_completion(),
            "baseline turn t1 must not trigger an unread completion"
        );

        // Recovery poll catches up via a fresh scan containing t2's outcome (succeeded) and
        // a newly started+succeeded turn t3 completed during acquisition.
        let catchup_tail = make_history_tail(
            vec![
                user_history_item(0, "t1"),
                outcome_history_item(1, "t1", "succeeded"),
                user_history_item(2, "t2"),
                outcome_history_item(3, "t2", "succeeded"),
                user_history_item(4, "t3"),
                outcome_history_item(5, "t3", "succeeded"),
            ],
            6,
        );
        apply_polled_activity_snapshot(
            &mut uninit,
            &make_sync("c2", 6),
            &state,
            0,
            false,
            Some(Ok(&catchup_tail)),
            &mut last_active,
        );
        assert!(!uninit.history_tail_incomplete);
        assert_eq!(uninit.last_cursor, "c2");
        assert!(uninit.activity.is_turn_finalized("t2"));
        assert!(uninit.activity.is_turn_finalized("t3"));
        assert!(
            uninit.activity.unread_completion(),
            "turns completed during initial acquisition must emit unread completion"
        );

        // Case C: Uninitialized tracker finishing an older checkpoint while a failed turn
        // completes during acquisition must emit unread_error on catch-up.
        let mut uninit_err = BackgroundTracker::default();
        let older_err_tail = make_history_tail(
            vec![
                user_history_item(0, "t1"),
                outcome_history_item(1, "t1", "succeeded"),
            ],
            2,
        );
        apply_polled_activity_snapshot(
            &mut uninit_err,
            &make_sync("c2", 4),
            &state,
            0,
            false,
            Some(Ok(&older_err_tail)),
            &mut last_active,
        );
        assert!(uninit_err.initialized);
        assert!(uninit_err.history_tail_incomplete);
        let catchup_err_tail = make_history_tail(
            vec![
                user_history_item(0, "t1"),
                outcome_history_item(1, "t1", "succeeded"),
                user_history_item(2, "t2"),
                outcome_history_item(3, "t2", "failed"),
            ],
            4,
        );
        apply_polled_activity_snapshot(
            &mut uninit_err,
            &make_sync("c2", 4),
            &state,
            0,
            false,
            Some(Ok(&catchup_err_tail)),
            &mut last_active,
        );
        assert!(!uninit_err.history_tail_incomplete);
        assert_eq!(uninit_err.last_cursor, "c2");
        assert!(uninit_err.activity.is_turn_finalized("t2"));
        assert!(
            uninit_err.activity.unread_error(),
            "failed turn completed during initial acquisition must emit unread error"
        );
    }

    #[test]
    fn polled_history_rewind_and_epoch_change_reset_stale_progress() {
        let make_sync = |epoch: &str, cursor: &str, total_items: u64| {
            let mut sync = make_polled_sync(cursor, None, 0);
            sync.daemon_epoch = epoch.to_string();
            sync.history.total_items = total_items;
            sync
        };
        let state = make_polled_state(false, Value::Null);
        let mut last_active = None;

        // Case A: Mid-scan rewind from 100 items to 60 after scanning 40 (60 >= 40, but 60 < 100).
        let mut tracker = BackgroundTracker::default();
        let mut page1 = make_history_tail(
            vec![
                user_history_item(0, "old-t1"),
                outcome_history_item(1, "old-t1", "succeeded"),
            ],
            100,
        );
        page1.next_page = Some("tok-40".to_string());
        apply_polled_activity_snapshot(
            &mut tracker,
            &make_sync("ep-1", "c1", 100),
            &state,
            38,
            false,
            Some(Ok(&page1)),
            &mut last_active,
        );
        tracker.last_raw_index = Some(39);
        assert_eq!(tracker.history_scan_offset, 40);
        assert_eq!(tracker.history_scan_total_items, Some(100));
        assert!(tracker.activity.is_turn_finalized("old-t1"));

        let rewound_sync = make_sync("ep-1", "c2", 60);
        assert!(
            reconcile_tracker_for_sync_boundary(&mut tracker, &rewound_sync),
            "rewind from 100 to 60 after scanning 40 must invalidate checkpoint and reset progress"
        );
        assert!(!tracker.initialized);
        assert_eq!(tracker.history_offset, 0);
        assert_eq!(tracker.last_raw_index, None);
        assert!(tracker.history_next_page.is_none());
        assert_eq!(tracker.history_scan_offset, 0);
        assert_eq!(tracker.history_scan_total_items, None);
        assert!(!tracker.activity.is_turn_finalized("old-t1"));

        // Replacement items at reused raw indices (0, 1 <= previous 39) must be processed, not skipped.
        let replacement_sync = make_sync("ep-1", "c3", 2);
        let replacement_tail = make_history_tail(
            vec![
                user_history_item(0, "replacement-t1"),
                outcome_history_item(1, "replacement-t1", "succeeded"),
            ],
            2,
        );
        apply_polled_activity_snapshot(
            &mut tracker,
            &replacement_sync,
            &state,
            0,
            false,
            Some(Ok(&replacement_tail)),
            &mut last_active,
        );
        assert!(tracker.initialized);
        assert_eq!(tracker.last_raw_index, Some(1));
        assert!(tracker.activity.is_turn_finalized("replacement-t1"));

        // Case B: Post-completion rewind (history_offset = 2 -> sync.history.total_items = 1).
        let shrunk_sync = make_sync("ep-1", "c4", 1);
        assert!(reconcile_tracker_for_sync_boundary(&mut tracker, &shrunk_sync));
        assert!(!tracker.initialized);
        assert_eq!(tracker.last_raw_index, None);
        assert_eq!(tracker.history_offset, 0);

        // Re-initialize in ep-1 with 2 items, then replace daemon epoch (ep-1 -> ep-2) with 2 items.
        apply_polled_activity_snapshot(
            &mut tracker,
            &replacement_sync,
            &state,
            0,
            false,
            Some(Ok(&replacement_tail)),
            &mut last_active,
        );
        assert!(tracker.initialized);
        assert_eq!(tracker.last_daemon_epoch.as_deref(), Some("ep-1"));

        // Case C: Daemon epoch replacement resets progress even when total_items did not shrink.
        let new_epoch_sync = make_sync("ep-2", "c1", 2);
        assert!(reconcile_tracker_for_sync_boundary(&mut tracker, &new_epoch_sync));
        assert!(!tracker.initialized);
        assert_eq!(tracker.last_raw_index, None);
        assert_eq!(tracker.history_offset, 0);
        assert!(!tracker.activity.is_turn_finalized("replacement-t1"));
    }

    #[tokio::test]
    async fn polled_history_invalidates_rejected_continuation_tokens_on_400_and_resync_after_progress() {
        let config = pt_sim::SimConfig::new()
            .with_history_page_item_limit(2)
            .with_seeded_turn("turn 1", pt_sim::ScriptedTurn::new().with_final_prose("ans 1"))
            .with_seeded_turn("turn 2", pt_sim::ScriptedTurn::new().with_final_prose("ans 2"))
            .with_seeded_turn("turn 3", pt_sim::ScriptedTurn::new().with_final_prose("ans 3"));
        let sim = pt_sim::SimDaemon::start(config).await.expect("start sim");
        let client = DaemonClient::new(
            sim.base_url(),
            pt_client::ZeroizingToken::new(sim.token().to_string()),
        );
        let sync = client.get_sync().await.expect("sync").value;
        let state = client.get_state().await.expect("state").value;

        // Case A: HTTP 400 invalid_cursor on a saved continuation token must set
        // invalidate_continuation = true and clear tracker.history_next_page so the next poll
        // starts fresh instead of retrying the rejected token forever.
        let mut tracker = BackgroundTracker {
            history_next_page: Some("corrupted-cursor-token".to_string()),
            history_scan_offset: 2,
            history_scan_epoch: Some(sync.daemon_epoch.clone()),
            history_tail_incomplete: true,
            ..Default::default()
        };
        let mut last_active = None;
        let rejected = fetch_polled_history_tail(
            &client,
            tracker.history_next_page.as_deref(),
            tracker.history_scan_offset,
            tokio::time::Instant::now() + Duration::from_secs(5),
        )
        .await;
        assert!(
            rejected.invalidate_continuation,
            "HTTP 400 invalid_cursor must invalidate saved continuation token"
        );
        assert!(matches!(rejected.result, Some(Err(_))));
        apply_polled_activity_snapshot(
            &mut tracker,
            &sync,
            &state,
            rejected.effective_initial_offset,
            rejected.invalidate_continuation,
            rejected
                .result
                .as_ref()
                .map(|res| res.as_ref().map_err(String::as_str)),
            &mut last_active,
        );
        assert!(
            tracker.history_next_page.is_none(),
            "rejected continuation token must be cleared from tracker"
        );

        // Next poll starts fresh (start_token = None) and completes.
        let recovered = fetch_polled_history_tail(
            &client,
            tracker.history_next_page.as_deref(),
            tracker.history_scan_offset,
            tokio::time::Instant::now() + Duration::from_secs(5),
        )
        .await;
        assert!(!recovered.invalidate_continuation);
        let recovered_tail = recovered
            .result
            .as_ref()
            .expect("recovered result")
            .as_ref()
            .expect("recovered ok");
        assert!(recovered_tail.is_complete());

        // Case B: ResyncRequired (409 epoch_mismatch) and HTTP 400 invalid_cursor AFTER a
        // successful first page must STILL invalidate the continuation and strip `next_page`
        // so applying partial results cannot restore the rejected token.
        for (status_line, body_json) in [
            (
                "HTTP/1.1 409 Conflict",
                r#"{"code":"epoch_mismatch","message":"daemon epoch changed"}"#,
            ),
            (
                "HTTP/1.1 400 Bad Request",
                r#"{"code":"invalid_cursor","message":"invalid token or cursor"}"#,
            ),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .expect("bind proxy");
            let proxy_addr = listener.local_addr().expect("proxy addr");
            let target_base = sim.base_url().to_string();
            let req_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let req_count_clone = req_count.clone();
            let status_line_task = status_line.to_string();
            let body_json = body_json.to_string();
            let proxy_task = tokio::spawn(async move {
                let http = reqwest::Client::new();
                loop {
                    let Ok((mut stream, _)) = listener.accept().await else {
                        break;
                    };
                    let http = http.clone();
                    let target_base = target_base.clone();
                    let req_count = req_count_clone.clone();
                    let status_line = status_line_task.clone();
                    let body_json = body_json.clone();
                    tokio::spawn(async move {
                        use tokio::io::{AsyncReadExt, AsyncWriteExt};
                        let mut buf = vec![0u8; 8192];
                        let Ok(n) = stream.read(&mut buf).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        let idx = req_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        if idx >= 1 {
                            let resp = format!(
                                "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_json}",
                                body_json.len()
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                            return;
                        }
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let first_line = req.lines().next().unwrap_or("");
                        let path_and_query = first_line.split_whitespace().nth(1).unwrap_or("/");
                        let auth = req
                            .lines()
                            .find_map(|l| {
                                l.strip_prefix("authorization: ")
                                    .or_else(|| l.strip_prefix("Authorization: "))
                            })
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        let url = format!("{target_base}{path_and_query}");
                        let mut builder = http.get(&url);
                        if !auth.is_empty() {
                            builder = builder.header("Authorization", auth);
                        }
                        let Ok(resp) = builder.send().await else {
                            return;
                        };
                        let status = resp.status();
                        let body = resp.bytes().await.unwrap_or_default();
                        let header = format!(
                            "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            status.as_u16(),
                            status.canonical_reason().unwrap_or("OK"),
                            body.len()
                        );
                        let _ = stream.write_all(header.as_bytes()).await;
                        let _ = stream.write_all(&body).await;
                    });
                }
            });

            let proxy_client = DaemonClient::new(
                format!("http://{proxy_addr}"),
                pt_client::ZeroizingToken::new(sim.token().to_string()),
            );
            let partial = fetch_polled_history_tail(
                &proxy_client,
                None,
                0,
                tokio::time::Instant::now() + Duration::from_secs(5),
            )
            .await;
            assert!(
                partial.invalidate_continuation,
                "failure after partial progress ({status_line}) must set invalidate_continuation"
            );
            let partial_tail = partial
                .result
                .as_ref()
                .expect("partial result")
                .as_ref()
                .expect("partial ok");
            assert_eq!(partial_tail.pages.len(), 1);
            assert!(
                partial_tail.next_page.is_none(),
                "rejected continuation token must be stripped from partial result ({status_line})"
            );

            let mut partial_tracker = BackgroundTracker::default();
            apply_polled_activity_snapshot(
                &mut partial_tracker,
                &sync,
                &state,
                partial.effective_initial_offset,
                partial.invalidate_continuation,
                partial
                    .result
                    .as_ref()
                    .map(|res| res.as_ref().map_err(String::as_str)),
                &mut last_active,
            );
            assert!(
                partial_tracker.history_next_page.is_none(),
                "applying partial results must not restore a rejected continuation token ({status_line})"
            );
            assert!(
                partial_tracker.history_tail_incomplete,
                "partial result after rejected continuation must remain incomplete ({status_line})"
            );
            assert!(!partial_tracker.initialized);
            assert!(partial_tracker.last_cursor.is_empty());

            proxy_task.abort();
        }

        sim.shutdown().await;
    }

    #[tokio::test]
    async fn polled_history_invalidates_expired_checkpoint_when_fresh_retry_times_out() {
        let config = pt_sim::SimConfig::new()
            .with_seeded_turn("turn 1", pt_sim::ScriptedTurn::new().with_final_prose("ans 1"));
        let sim = pt_sim::SimDaemon::start(config).await.expect("start sim");
        let sim_client = DaemonClient::new(
            sim.base_url(),
            pt_client::ZeroizingToken::new(sim.token().to_string()),
        );
        let sync = sim_client.get_sync().await.expect("sync").value;
        let state = sim_client.get_state().await.expect("state").value;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind proxy");
        let proxy_addr = listener.local_addr().expect("proxy addr");
        let target_base = sim.base_url().to_string();
        let expired_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let fresh_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let expired_hits_task = expired_hits.clone();
        let fresh_hits_task = fresh_hits.clone();
        let proxy_task = tokio::spawn(async move {
            let http = reqwest::Client::new();
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let http = http.clone();
                let target_base = target_base.clone();
                let expired_hits = expired_hits_task.clone();
                let fresh_hits = fresh_hits_task.clone();
                tokio::spawn(async move {
                    use tokio::io::{AsyncReadExt, AsyncWriteExt};
                    let mut buf = vec![0u8; 8192];
                    let Ok(n) = stream.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let path_and_query = first_line.split_whitespace().nth(1).unwrap_or("/");
                    // Each request takes 180ms: fits independently inside a 280ms deadline,
                    // while expired + fresh combined (360ms) exceeds the 280ms deadline.
                    tokio::time::sleep(Duration::from_millis(180)).await;
                    if path_and_query.contains("checkpoint=expired-tok") {
                        expired_hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        let body = r#"{"code":"checkpoint_expired","message":"checkpoint expired"}"#;
                        let resp = format!(
                            "HTTP/1.1 410 Gone\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        return;
                    }
                    fresh_hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let auth = req
                        .lines()
                        .find_map(|l| {
                            l.strip_prefix("authorization: ")
                                .or_else(|| l.strip_prefix("Authorization: "))
                        })
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let url = format!("{target_base}{path_and_query}");
                    let mut builder = http.get(&url);
                    if !auth.is_empty() {
                        builder = builder.header("Authorization", auth);
                    }
                    let Ok(resp) = builder.send().await else {
                        return;
                    };
                    let status = resp.status();
                    let body = resp.bytes().await.unwrap_or_default();
                    let header = format!(
                        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        status.as_u16(),
                        status.canonical_reason().unwrap_or("OK"),
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes()).await;
                    let _ = stream.write_all(&body).await;
                });
            }
        });

        let proxy_client = DaemonClient::new(
            format!("http://{proxy_addr}"),
            pt_client::ZeroizingToken::new(sim.token().to_string()),
        );
        let mut tracker = BackgroundTracker {
            history_next_page: Some("expired-tok".to_string()),
            history_scan_offset: 2,
            history_scan_epoch: Some(sync.daemon_epoch.clone()),
            history_tail_incomplete: true,
            ..Default::default()
        };
        let mut last_active = None;

        // Poll 1: expired-tok returns 410 after 180ms; the fresh retry times out at 280ms.
        // The expired token must still be invalidated so it is never retried again.
        let poll1 = fetch_polled_history_tail(
            &proxy_client,
            tracker.history_next_page.as_deref(),
            tracker.history_scan_offset,
            tokio::time::Instant::now() + Duration::from_millis(280),
        )
        .await;
        assert!(
            poll1.invalidate_continuation,
            "410 checkpoint_expired followed by fresh timeout must still invalidate continuation"
        );
        assert!(matches!(poll1.result, Some(Err(_))));
        apply_polled_activity_snapshot(
            &mut tracker,
            &sync,
            &state,
            poll1.effective_initial_offset,
            poll1.invalidate_continuation,
            poll1
                .result
                .as_ref()
                .map(|res| res.as_ref().map_err(String::as_str)),
            &mut last_active,
        );
        assert!(
            tracker.history_next_page.is_none(),
            "expired continuation token must be cleared from tracker after timeout on fresh retry"
        );

        // Poll 2: standalone fresh request fits comfortably inside the same 280ms deadline.
        let poll2 = fetch_polled_history_tail(
            &proxy_client,
            tracker.history_next_page.as_deref(),
            tracker.history_scan_offset,
            tokio::time::Instant::now() + Duration::from_millis(280),
        )
        .await;
        assert!(!poll2.invalidate_continuation);
        let tail2 = poll2
            .result
            .as_ref()
            .expect("poll2 result")
            .as_ref()
            .expect("poll2 ok");
        assert!(tail2.is_complete());
        assert_eq!(
            expired_hits.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "expired continuation token must never be retried on subsequent polls"
        );
        assert!(fresh_hits.load(std::sync::atomic::Ordering::SeqCst) >= 1);

        proxy_task.abort();
        sim.shutdown().await;
    }

    #[test]
    fn polled_history_fresh_rewind_between_sync_and_history_resets_tracker() {
        let make_sync = |cursor: &str, total_items: u64| {
            let mut sync = make_polled_sync(cursor, None, 0);
            sync.daemon_epoch = "ep-1".to_string();
            sync.history.total_items = total_items;
            sync
        };
        let state = make_polled_state(false, Value::Null);
        let mut last_active = None;

        // Tracker previously processed 100 items (last_raw_index = 99).
        let mut tracker = BackgroundTracker::default();
        let initial_items: Vec<_> = (0..50u64)
            .flat_map(|i| {
                let tid = format!("old-t{i}");
                [
                    user_history_item(i * 2, &tid),
                    outcome_history_item(i * 2 + 1, &tid, "succeeded"),
                ]
            })
            .collect();
        let init_tail = make_history_tail(initial_items, 100);
        apply_polled_activity_snapshot(
            &mut tracker,
            &make_sync("c1", 100),
            &state,
            0,
            false,
            Some(Ok(&init_tail)),
            &mut last_active,
        );
        assert!(tracker.initialized);
        assert_eq!(tracker.history_offset, 100);
        assert_eq!(tracker.last_raw_index, Some(99));
        assert!(tracker.activity.is_turn_finalized("old-t0"));

        // /sync reports 102 (no rewind detected yet), then history rewinds to 60 before an
        // ordinary fresh /history fetch (restarted_from_fresh = false, initial_offset = 0).
        let pre_rewind_sync = make_sync("c2", 102);
        assert!(!reconcile_tracker_for_sync_boundary(
            &mut tracker,
            &pre_rewind_sync
        ));
        let rewound_items: Vec<_> = (0..30u64)
            .flat_map(|i| {
                let tid = format!("rep-t{i}");
                [
                    user_history_item(i * 2, &tid),
                    outcome_history_item(i * 2 + 1, &tid, "succeeded"),
                ]
            })
            .collect();
        let rewound_tail = make_history_tail(rewound_items, 60);
        assert!(!rewound_tail.restarted_from_fresh);
        apply_polled_activity_snapshot(
            &mut tracker,
            &pre_rewind_sync,
            &state,
            0,
            false,
            Some(Ok(&rewound_tail)),
            &mut last_active,
        );
        assert!(
            !tracker.activity.is_turn_finalized("old-t0"),
            "stale pre-rewind activity must be cleared on fresh history shrinkage"
        );
        assert!(
            tracker.activity.is_turn_finalized("rep-t0"),
            "replacement baseline items at reused indices must be processed"
        );
        assert_eq!(tracker.history_offset, 60);
        assert_eq!(
            tracker.last_raw_index,
            Some(59),
            "last_raw_index must be reset to replacement tail instead of staying at 99"
        );
        assert!(tracker.history_tail_incomplete);
        assert!(tracker.last_cursor.is_empty());

        // Subsequent poll after rewind: a new replacement turn completes at indices 60, 61 (<= 99).
        let post_rewind_sync = make_sync("c3", 62);
        assert!(!reconcile_tracker_for_sync_boundary(
            &mut tracker,
            &post_rewind_sync
        ));
        let mut post_items: Vec<_> = (0..30u64)
            .flat_map(|i| {
                let tid = format!("rep-t{i}");
                [
                    user_history_item(i * 2, &tid),
                    outcome_history_item(i * 2 + 1, &tid, "succeeded"),
                ]
            })
            .collect();
        post_items.push(user_history_item(60, "rep-new"));
        post_items.push(outcome_history_item(61, "rep-new", "succeeded"));
        let post_tail = make_history_tail(post_items, 62);
        apply_polled_activity_snapshot(
            &mut tracker,
            &post_rewind_sync,
            &state,
            0,
            false,
            Some(Ok(&post_tail)),
            &mut last_active,
        );
        assert!(!tracker.history_tail_incomplete);
        assert_eq!(tracker.last_cursor, "c3");
        assert_eq!(tracker.last_raw_index, Some(61));
        assert!(
            tracker.activity.is_turn_finalized("rep-new"),
            "replacement outcome at index 61 (< old 99) must not be suppressed"
        );
        assert!(
            tracker.activity.unread_completion(),
            "new replacement turn after rewind must produce an unread completion"
        );
    }

    #[tokio::test]
    async fn polled_history_first_fetch_keeps_baseline_across_checkpoint_expiry() {
        use axum::{http::StatusCode, routing::get, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        // New turns retire prior notifications, so exercise each final outcome separately.
        for (total, outcome) in [(104, "succeeded"), (104, "failed"), (98, "failed")] {
            let mut items = Vec::new();
            for index in (0..total).step_by(2) {
                let id = format!("turn-{index}");
                items.push(user_history_item(index, &id));
                let result = if index + 2 == total {
                    outcome
                } else {
                    "succeeded"
                };
                items.push(outcome_history_item(index + 1, &id, result));
            }
            let first = json!({
                "checkpoint_id": "original", "expires_at": "2099-01-01T00:00:00Z",
                "total_items": 100, "truncated": false, "items": &items[..40],
                "next_page": "expired",
            });
            // Leave the rewound scan incomplete so its new boundary remains observable.
            let rewind = total < 100;
            let fresh_len = if rewind { 60 } else { items.len() };
            let fresh = json!({
                "checkpoint_id": "replacement", "expires_at": "2099-01-01T00:00:00Z",
                "total_items": total, "truncated": false, "items": &items[..fresh_len],
                "next_page": rewind.then_some("remaining"),
            });
            let requests = Arc::new(AtomicUsize::new(0));
            let count = requests.clone();
            let handler = move |uri: axum::http::Uri| {
                let response = match (count.fetch_add(1, Ordering::SeqCst), uri.query()) {
                    (0, Some("checkpoint=fresh")) => (StatusCode::OK, Json(first.clone())),
                    (1, Some("checkpoint=expired")) => (
                        StatusCode::GONE,
                        Json(json!({"code": "checkpoint_expired", "message": "expired"})),
                    ),
                    (2, Some("checkpoint=fresh")) => (StatusCode::OK, Json(fresh.clone())),
                    (3, Some("checkpoint=remaining")) if rewind => (
                        StatusCode::SERVICE_UNAVAILABLE,
                        Json(json!({"code": "unavailable", "message": "retry later"})),
                    ),
                    request => panic!("unexpected history request: {request:?}"),
                };
                async move { response }
            };
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let client = DaemonClient::new(
                format!("http://{}", listener.local_addr().unwrap()),
                pt_client::ZeroizingToken::new("test".to_string()),
            );
            let server = tokio::spawn(async move {
                axum::serve(listener, Router::new().fallback(get(handler)))
                    .await
                    .unwrap();
            });

            let fetched = fetch_polled_history_tail(
                &client,
                None,
                0,
                tokio::time::Instant::now() + Duration::from_secs(5),
            )
            .await;
            server.abort();
            assert_eq!(requests.load(Ordering::SeqCst), if rewind { 4 } else { 3 });
            assert_eq!(fetched.first_observed_total_items, Some(100));
            let tail = fetched.result.as_ref().unwrap().as_ref().unwrap();
            assert!(tail.restarted_from_fresh);
            assert_eq!(tail.item_count(), fresh_len);

            let mut tracker = BackgroundTracker::default();
            let mut sync = make_polled_sync("initial", None, 0);
            sync.history.total_items = 100;
            fetched.apply_to(
                &mut tracker,
                &sync,
                &make_polled_state(false, Value::Null),
                &mut None,
            );
            assert_eq!(tracker.history_offset, fresh_len as u64);
            assert_eq!(tracker.last_raw_index, Some(fresh_len as u64 - 1));
            if rewind {
                assert!(!tracker.initialized);
                assert_eq!(tracker.initial_baseline_total_items, Some(98));
                assert_eq!(tracker.history_next_page.as_deref(), Some("remaining"));
                assert!(!tracker.activity.unread_completion());
                assert!(!tracker.activity.unread_error());
                assert_eq!(tracker.history_high_water_items(), total);
            } else {
                assert!(tracker.initialized);
                assert_eq!(tracker.initial_baseline_total_items, None);
                assert!(tracker.activity.is_turn_finalized("turn-100"));
                assert!(tracker.activity.is_turn_finalized("turn-102"));
                assert_eq!(tracker.activity.unread_completion(), outcome == "succeeded");
                assert_eq!(tracker.activity.unread_error(), outcome == "failed");
            }
        }
    }

    #[test]
    fn polled_history_checkpoint_expiry_during_baseline_preserves_original_boundary() {
        let make_sync = |cursor: &str, total_items: u64| {
            let mut sync = make_polled_sync(cursor, None, 0);
            sync.daemon_epoch = "ep-1".to_string();
            sync.history.total_items = total_items;
            sync
        };
        let state = make_polled_state(false, Value::Null);
        let mut last_active = None;

        // Build 100 baseline items: 49 completed turns (0..98) plus an in-flight turn at 98..100
        // whose outcome arrives post-baseline at index 100.
        let build_baseline_items = || -> Vec<Value> {
            let mut items: Vec<Value> = (0..49u64)
                .flat_map(|i| {
                    let tid = format!("base-t{i}");
                    [
                        user_history_item(i * 2, &tid),
                        outcome_history_item(i * 2 + 1, &tid, "succeeded"),
                    ]
                })
                .collect();
            items.push(user_history_item(98, "base-inflight"));
            items.push(user_history_item(99, "base-inflight-2"));
            items
        };

        // Case A: Initial acquisition starts at 100 items (partial page 0..40), history grows to
        // 104, and continuation expires so the fresh retry returns all 104 items matching /sync.
        // Items 0..100 must be seeded as baseline while items 100..104 are reconciled
        // incrementally so new completions/failures are not swallowed.
        let mut tracker = BackgroundTracker::default();
        let mut page1 = make_history_tail(build_baseline_items()[..40].to_vec(), 100);
        page1.next_page = Some("cp-base-1".to_string());
        apply_polled_activity_snapshot(
            &mut tracker,
            &make_sync("c1", 100),
            &state,
            0,
            false,
            Some(Ok(&page1)),
            &mut last_active,
        );
        assert!(!tracker.initialized);
        assert_eq!(tracker.initial_baseline_total_items, Some(100));
        assert_eq!(tracker.history_next_page.as_deref(), Some("cp-base-1"));
        assert!(!tracker.activity.unread_completion());

        let mut grown_items = build_baseline_items();
        grown_items.push(outcome_history_item(100, "base-inflight", "succeeded"));
        grown_items.push(outcome_history_item(101, "base-inflight-2", "succeeded"));
        grown_items.push(user_history_item(102, "new-ok"));
        grown_items.push(outcome_history_item(103, "new-ok", "succeeded"));
        let mut fresh_104 = make_history_tail(grown_items, 104);
        fresh_104.restarted_from_fresh = true;

        apply_polled_activity_snapshot(
            &mut tracker,
            &make_sync("c2", 104),
            &state,
            0,
            false,
            Some(Ok(&fresh_104)),
            &mut last_active,
        );
        assert!(tracker.initialized);
        assert_eq!(tracker.initial_baseline_total_items, None);
        assert!(!tracker.history_tail_incomplete);
        assert_eq!(tracker.last_cursor, "c2");
        assert_eq!(tracker.history_offset, 104);
        assert_eq!(tracker.last_raw_index, Some(103));
        assert!(tracker.activity.is_turn_finalized("base-t0"));
        assert!(tracker.activity.is_turn_finalized("base-inflight"));
        assert!(tracker.activity.is_turn_finalized("new-ok"));
        assert!(
            tracker.activity.unread_completion(),
            "post-baseline completions after checkpoint expiry must not be swallowed into SeedBaseline"
        );

        // Case B: Continuation expires AND fresh retry times out (clearing continuation), then
        // a later fresh fetch returns all 104 items including a post-baseline failure.
        let mut fail_tracker = BackgroundTracker::default();
        apply_polled_activity_snapshot(
            &mut fail_tracker,
            &make_sync("c1", 100),
            &state,
            0,
            false,
            Some(Ok(&page1)),
            &mut last_active,
        );
        assert_eq!(fail_tracker.initial_baseline_total_items, Some(100));

        // Simulate poll_single_unsubscribed_session clearing continuation on 410 + timeout.
        fail_tracker.clear_history_continuation();
        apply_polled_activity_snapshot(
            &mut fail_tracker,
            &make_sync("c2", 104),
            &state,
            0,
            true,
            Some(Err("timed out fetching history tail")),
            &mut last_active,
        );
        assert!(!fail_tracker.initialized);
        assert!(fail_tracker.history_next_page.is_none());
        assert_eq!(
            fail_tracker.initial_baseline_total_items,
            Some(100),
            "continuation invalidation must not erase initial_baseline_total_items"
        );

        let mut failed_items = build_baseline_items();
        failed_items.push(outcome_history_item(100, "base-inflight", "succeeded"));
        failed_items.push(outcome_history_item(101, "base-inflight-2", "succeeded"));
        failed_items.push(user_history_item(102, "new-fail"));
        failed_items.push(outcome_history_item(103, "new-fail", "failed"));
        let fresh_failed_104 = make_history_tail(failed_items, 104);
        apply_polled_activity_snapshot(
            &mut fail_tracker,
            &make_sync("c3", 104),
            &state,
            0,
            false,
            Some(Ok(&fresh_failed_104)),
            &mut last_active,
        );
        assert!(fail_tracker.initialized);
        assert_eq!(fail_tracker.initial_baseline_total_items, None);
        assert!(fail_tracker.activity.is_turn_finalized("new-fail"));
        assert!(
            fail_tracker.activity.unread_error(),
            "post-baseline failure after continuation expiry+timeout must surface unread_error"
        );
        assert!(
            fail_tracker.activity.summary(0, 0, None).discreet_error.is_some(),
            "post-baseline failure must surface discreet_error"
        );

        // Case C: Multi-page fresh retry crosses the baseline boundary mid-scan (page 1 covers
        // 0..102 with next_page, page 2 covers 102..104).
        let mut paged_tracker = BackgroundTracker::default();
        apply_polled_activity_snapshot(
            &mut paged_tracker,
            &make_sync("c1", 100),
            &state,
            0,
            false,
            Some(Ok(&page1)),
            &mut last_active,
        );
        let mut paged_items = build_baseline_items();
        paged_items.push(user_history_item(100, "new-p1"));
        paged_items.push(outcome_history_item(101, "new-p1", "succeeded"));
        paged_items.push(user_history_item(102, "new-p2"));
        paged_items.push(outcome_history_item(103, "new-p2", "failed"));
        let mut fresh_p1 = make_history_tail(paged_items[..102].to_vec(), 104);
        fresh_p1.next_page = Some("cp-fresh-2".to_string());
        fresh_p1.restarted_from_fresh = true;
        apply_polled_activity_snapshot(
            &mut paged_tracker,
            &make_sync("c2", 104),
            &state,
            0,
            false,
            Some(Ok(&fresh_p1)),
            &mut last_active,
        );
        assert!(
            paged_tracker.initialized,
            "crossing initial_baseline_total_items must lock in initialization"
        );
        assert_eq!(paged_tracker.initial_baseline_total_items, None);
        assert!(paged_tracker.history_tail_incomplete);
        assert!(paged_tracker.activity.unread_completion());
        assert_eq!(paged_tracker.history_scan_offset, 102);

        let fresh_p2 = make_history_tail(paged_items[102..104].to_vec(), 104);
        apply_polled_activity_snapshot(
            &mut paged_tracker,
            &make_sync("c3", 104),
            &state,
            102,
            false,
            Some(Ok(&fresh_p2)),
            &mut last_active,
        );
        assert!(!paged_tracker.history_tail_incomplete);
        assert_eq!(paged_tracker.last_cursor, "c3");
        assert!(paged_tracker.activity.unread_error());

        // Case D: Genuine rewind during uninitialized baseline resets initial_baseline_total_items.
        let mut rewind_tracker = BackgroundTracker::default();
        apply_polled_activity_snapshot(
            &mut rewind_tracker,
            &make_sync("c1", 100),
            &state,
            0,
            false,
            Some(Ok(&page1)),
            &mut last_active,
        );
        rewind_tracker.clear_history_continuation();
        assert_eq!(rewind_tracker.initial_baseline_total_items, Some(100));
        assert!(
            reconcile_tracker_for_sync_boundary(&mut rewind_tracker, &make_sync("c2", 60)),
            "rewind below initial_baseline_total_items must reset tracker even after continuation invalidation"
        );
        assert_eq!(rewind_tracker.initial_baseline_total_items, None);
        assert_eq!(rewind_tracker.history_offset, 0);
        assert_eq!(rewind_tracker.last_raw_index, None);
    }

    #[test]
    fn polled_history_partial_scan_invalidation_preserves_rewind_watermark() {
        let make_sync = |cursor: &str, total_items: u64| {
            let mut sync = make_polled_sync(cursor, None, 0);
            sync.daemon_epoch = "ep-1".to_string();
            sync.history.total_items = total_items;
            sync
        };
        let state = make_polled_state(false, Value::Null);
        let mut last_active = None;

        // 1. Initialize tracker with 100 processed items (last_raw_index = 99).
        let mut tracker = BackgroundTracker::default();
        let initial_items: Vec<_> = (0..50u64)
            .flat_map(|i| {
                let tid = format!("old-t{i}");
                [
                    user_history_item(i * 2, &tid),
                    outcome_history_item(i * 2 + 1, &tid, "succeeded"),
                ]
            })
            .collect();
        let init_tail = make_history_tail(initial_items.clone(), 100);
        apply_polled_activity_snapshot(
            &mut tracker,
            &make_sync("c1", 100),
            &state,
            0,
            false,
            Some(Ok(&init_tail)),
            &mut last_active,
        );
        assert!(tracker.initialized);
        assert_eq!(tracker.history_offset, 100);
        assert_eq!(tracker.processed_high_water_items, 100);
        assert_eq!(tracker.last_raw_index, Some(99));

        // 2. Fetch a fresh partial prefix of 20 items on a 102-item history, lowering
        // history_offset to 20 while keeping last_raw_index = 99.
        let mut partial_prefix = make_history_tail(initial_items[..20].to_vec(), 102);
        partial_prefix.next_page = Some("cp-partial-20".to_string());
        apply_polled_activity_snapshot(
            &mut tracker,
            &make_sync("c2", 102),
            &state,
            0,
            false,
            Some(Ok(&partial_prefix)),
            &mut last_active,
        );
        assert_eq!(tracker.history_offset, 20);
        assert_eq!(tracker.last_raw_index, Some(99));
        assert_eq!(tracker.processed_high_water_items, 100);
        assert_eq!(tracker.history_scan_total_items, Some(102));

        // 3. Continuation expires and fresh retry times out: clearing continuation discards
        // history_scan_total_items and history_scan_offset while history_offset remains 20.
        tracker.clear_history_continuation();
        apply_polled_activity_snapshot(
            &mut tracker,
            &make_sync("c2", 102),
            &state,
            0,
            true,
            Some(Err("timed out fetching history tail")),
            &mut last_active,
        );
        assert_eq!(tracker.history_offset, 20);
        assert_eq!(tracker.history_scan_offset, 0);
        assert_eq!(tracker.history_scan_total_items, None);
        assert_eq!(tracker.last_raw_index, Some(99));
        assert_eq!(tracker.processed_high_water_items, 100);

        let replacement_items_60: Vec<_> = (0..30u64)
            .flat_map(|i| {
                let tid = format!("rep-t{i}");
                [
                    user_history_item(i * 2, &tid),
                    outcome_history_item(i * 2 + 1, &tid, "succeeded"),
                ]
            })
            .collect();
        let mut replacement_items_62 = replacement_items_60.clone();
        replacement_items_62.push(user_history_item(60, "rep-new"));
        replacement_items_62.push(outcome_history_item(61, "rep-new", "succeeded"));

        // Sub-case A: Subsequent rewind to 60 is caught by reconcile_tracker_for_sync_boundary.
        let mut sync_rewind_tracker = tracker.clone();
        let rewound_sync = make_sync("c3", 60);
        assert!(
            reconcile_tracker_for_sync_boundary(&mut sync_rewind_tracker, &rewound_sync),
            "rewind to 60 must be detected against preserved high-water mark 100 even when history_offset is 20"
        );
        assert!(!sync_rewind_tracker.initialized);
        assert_eq!(sync_rewind_tracker.last_raw_index, None);
        assert_eq!(sync_rewind_tracker.processed_high_water_items, 0);

        let rep_tail_60 = make_history_tail(replacement_items_60.clone(), 60);
        apply_polled_activity_snapshot(
            &mut sync_rewind_tracker,
            &rewound_sync,
            &state,
            0,
            false,
            Some(Ok(&rep_tail_60)),
            &mut last_active,
        );
        assert!(sync_rewind_tracker.initialized);
        assert_eq!(sync_rewind_tracker.last_raw_index, Some(59));
        assert!(sync_rewind_tracker.activity.is_turn_finalized("rep-t0"));
        assert!(!sync_rewind_tracker.activity.is_turn_finalized("old-t0"));

        let rep_tail_62 = make_history_tail(replacement_items_62.clone(), 62);
        apply_polled_activity_snapshot(
            &mut sync_rewind_tracker,
            &make_sync("c4", 62),
            &state,
            0,
            false,
            Some(Ok(&rep_tail_62)),
            &mut last_active,
        );
        assert!(sync_rewind_tracker.activity.is_turn_finalized("rep-new"));
        assert!(
            sync_rewind_tracker.activity.unread_completion(),
            "replacement outcome at index 61 (< old 99) must not be skipped"
        );

        // Sub-case B: Rewind to 60 happens between /sync (still 102) and fresh /history (60),
        // caught by apply_polled_activity_snapshot's fresh-tail shrinkage check.
        let mut tail_rewind_tracker = tracker;
        let pre_rewind_sync = make_sync("c3", 102);
        assert!(!reconcile_tracker_for_sync_boundary(
            &mut tail_rewind_tracker,
            &pre_rewind_sync
        ));
        apply_polled_activity_snapshot(
            &mut tail_rewind_tracker,
            &pre_rewind_sync,
            &state,
            0,
            false,
            Some(Ok(&rep_tail_60)),
            &mut last_active,
        );
        assert!(!tail_rewind_tracker.activity.is_turn_finalized("old-t0"));
        assert!(tail_rewind_tracker.activity.is_turn_finalized("rep-t0"));
        assert_eq!(tail_rewind_tracker.last_raw_index, Some(59));
        assert_eq!(tail_rewind_tracker.processed_high_water_items, 60);

        apply_polled_activity_snapshot(
            &mut tail_rewind_tracker,
            &make_sync("c4", 62),
            &state,
            0,
            false,
            Some(Ok(&rep_tail_62)),
            &mut last_active,
        );
        assert!(tail_rewind_tracker.activity.is_turn_finalized("rep-new"));
        assert!(
            tail_rewind_tracker.activity.unread_completion(),
            "replacement outcome at index 61 (< old 99) after fresh-tail rewind must produce unread completion"
        );
    }

    #[tokio::test]
    async fn polled_history_failed_fresh_retry_binds_initial_baseline_to_daemon_epoch() {
        use axum::{http::StatusCode, routing::get, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let items_ep1: Vec<Value> = (0..50u64)
            .flat_map(|i| {
                let tid = format!("ep1-t{i}");
                [
                    user_history_item(i * 2, &tid),
                    outcome_history_item(i * 2 + 1, &tid, "succeeded"),
                ]
            })
            .collect();
        let first_page = json!({
            "checkpoint_id": "ep1-cp",
            "expires_at": "2099-01-01T00:00:00Z",
            "total_items": 100,
            "truncated": false,
            "items": &items_ep1[..40],
            "next_page": "expired",
        });
        let requests = Arc::new(AtomicUsize::new(0));
        let count = requests.clone();
        let handler = move |uri: axum::http::Uri| {
            let response = match (count.fetch_add(1, Ordering::SeqCst), uri.query()) {
                (0, Some("checkpoint=fresh")) => (StatusCode::OK, Json(first_page.clone())),
                (1, Some("checkpoint=expired")) => (
                    StatusCode::GONE,
                    Json(json!({"code": "checkpoint_expired", "message": "expired"})),
                ),
                (2, Some("checkpoint=fresh")) => (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({"code": "unavailable", "message": "retry failed"})),
                ),
                request => panic!("unexpected history request: {request:?}"),
            };
            async move { response }
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = DaemonClient::new(
            format!("http://{}", listener.local_addr().unwrap()),
            pt_client::ZeroizingToken::new("test".to_string()),
        );
        let server = tokio::spawn(async move {
            axum::serve(listener, Router::new().fallback(get(handler)))
                .await
                .unwrap();
        });

        let fetched = fetch_polled_history_tail(
            &client,
            None,
            0,
            tokio::time::Instant::now() + Duration::from_secs(5),
        )
        .await;
        server.abort();
        assert_eq!(requests.load(Ordering::SeqCst), 3);
        assert_eq!(fetched.first_observed_total_items, Some(100));
        assert!(matches!(fetched.result, Some(Err(_))));

        let state = make_polled_state(false, Value::Null);
        let mut sync_ep1 = make_polled_sync("c1", None, 0);
        sync_ep1.daemon_epoch = "ep-1".to_string();
        sync_ep1.history.total_items = 100;

        let mut tracker = BackgroundTracker::default();
        fetched.apply_to(&mut tracker, &sync_ep1, &state, &mut None);
        assert!(!tracker.initialized);
        assert_eq!(tracker.initial_baseline_total_items, Some(100));
        assert_eq!(
            tracker.last_daemon_epoch.as_deref(),
            Some("ep-1"),
            "installing initial_baseline_total_items on a failed fresh retry must bind daemon_epoch"
        );

        // Sub-case A: Subsequent poll against a DIFFERENT daemon epoch with equal-or-greater
        // history (104 items) must reset the obsolete baseline so ep-2 historical outcomes are
        // not surfaced as new unread activity.
        let mut new_epoch_tracker = tracker.clone();
        let mut sync_ep2 = make_polled_sync("c-ep2", None, 0);
        sync_ep2.daemon_epoch = "ep-2".to_string();
        sync_ep2.history.total_items = 104;
        assert!(
            reconcile_tracker_for_sync_boundary(&mut new_epoch_tracker, &sync_ep2),
            "epoch change after failed fresh retry must reset obsolete initial_baseline_total_items"
        );
        assert_eq!(new_epoch_tracker.initial_baseline_total_items, None);
        assert_eq!(new_epoch_tracker.last_daemon_epoch, None);

        let items_ep2: Vec<Value> = (0..52u64)
            .flat_map(|i| {
                let tid = format!("ep2-t{i}");
                [
                    user_history_item(i * 2, &tid),
                    outcome_history_item(i * 2 + 1, &tid, "failed"),
                ]
            })
            .collect();
        let tail_ep2 = make_history_tail(items_ep2, 104);
        apply_polled_activity_snapshot(
            &mut new_epoch_tracker,
            &sync_ep2,
            &state,
            0,
            false,
            Some(Ok(&tail_ep2)),
            &mut None,
        );
        assert!(new_epoch_tracker.initialized);
        assert!(
            !new_epoch_tracker.activity.unread_error(),
            "ep-2 historical failures must be seeded as baseline, not reported as unread"
        );

        // Sub-case B: Subsequent poll against the SAME daemon epoch preserves the 100-item
        // baseline boundary and reconciles post-baseline items 100..104 as new activity.
        let mut same_epoch_tracker = tracker;
        let mut sync_ep1_grown = make_polled_sync("c2", None, 0);
        sync_ep1_grown.daemon_epoch = "ep-1".to_string();
        sync_ep1_grown.history.total_items = 104;
        assert!(!reconcile_tracker_for_sync_boundary(
            &mut same_epoch_tracker,
            &sync_ep1_grown
        ));
        let mut grown_ep1 = items_ep1;
        grown_ep1.push(user_history_item(100, "ep1-new-1"));
        grown_ep1.push(outcome_history_item(101, "ep1-new-1", "succeeded"));
        grown_ep1.push(user_history_item(102, "ep1-new-2"));
        grown_ep1.push(outcome_history_item(103, "ep1-new-2", "failed"));
        let tail_ep1_grown = make_history_tail(grown_ep1, 104);
        apply_polled_activity_snapshot(
            &mut same_epoch_tracker,
            &sync_ep1_grown,
            &state,
            0,
            false,
            Some(Ok(&tail_ep1_grown)),
            &mut None,
        );
        assert!(same_epoch_tracker.initialized);
        assert!(same_epoch_tracker.activity.is_turn_finalized("ep1-new-2"));
        assert!(same_epoch_tracker.activity.unread_error());
    }

    #[tokio::test]
    async fn polled_history_multiple_checkpoint_expiries_preserve_observed_rewind() {
        use axum::{http::StatusCode, routing::get, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        // Exercise 100 -> expired -> 98 -> expired -> 100 (replacement at 98..100)
        // and 100 -> expired -> 98 -> expired -> 102 (replacement at 98..102).
        for (final_total, final_outcome) in [(100u64, "failed"), (102u64, "succeeded")] {
            let mut base_items: Vec<Value> = (0..49u64)
                .flat_map(|i| {
                    let tid = format!("base-t{i}");
                    [
                        user_history_item(i * 2, &tid),
                        outcome_history_item(i * 2 + 1, &tid, "succeeded"),
                    ]
                })
                .collect();
            let mut initial_100 = base_items.clone();
            initial_100.push(user_history_item(98, "old-98"));
            initial_100.push(outcome_history_item(99, "old-98", "succeeded"));

            let mut final_items = base_items.clone();
            final_items.push(user_history_item(98, "rep-98"));
            final_items.push(outcome_history_item(
                99,
                "rep-98",
                if final_total == 100 {
                    final_outcome
                } else {
                    "succeeded"
                },
            ));
            if final_total == 102 {
                final_items.push(user_history_item(100, "rep-100"));
                final_items.push(outcome_history_item(101, "rep-100", final_outcome));
            }

            let page_100 = json!({
                "checkpoint_id": "cp-100",
                "expires_at": "2099-01-01T00:00:00Z",
                "total_items": 100,
                "truncated": false,
                "items": &initial_100[..40],
                "next_page": "expired-1",
            });
            let page_98 = json!({
                "checkpoint_id": "cp-98",
                "expires_at": "2099-01-01T00:00:00Z",
                "total_items": 98,
                "truncated": false,
                "items": &base_items[..40],
                "next_page": "expired-2",
            });
            let page_final = json!({
                "checkpoint_id": "cp-final",
                "expires_at": "2099-01-01T00:00:00Z",
                "total_items": final_total,
                "truncated": false,
                "items": &final_items,
                "next_page": Value::Null,
            });

            let requests = Arc::new(AtomicUsize::new(0));
            let count = requests.clone();
            let handler = move |uri: axum::http::Uri| {
                let response = match (count.fetch_add(1, Ordering::SeqCst), uri.query()) {
                    (0, Some("checkpoint=fresh")) => (StatusCode::OK, Json(page_100.clone())),
                    (1, Some("checkpoint=expired-1")) => (
                        StatusCode::GONE,
                        Json(json!({"code": "checkpoint_expired", "message": "expired 1"})),
                    ),
                    (2, Some("checkpoint=fresh")) => (StatusCode::OK, Json(page_98.clone())),
                    (3, Some("checkpoint=expired-2")) => (
                        StatusCode::GONE,
                        Json(json!({"code": "checkpoint_expired", "message": "expired 2"})),
                    ),
                    (4, Some("checkpoint=fresh")) => (StatusCode::OK, Json(page_final.clone())),
                    request => panic!("unexpected history request: {request:?}"),
                };
                async move { response }
            };
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let client = DaemonClient::new(
                format!("http://{}", listener.local_addr().unwrap()),
                pt_client::ZeroizingToken::new("test".to_string()),
            );
            let server = tokio::spawn(async move {
                axum::serve(listener, Router::new().fallback(get(handler)))
                    .await
                    .unwrap();
            });

            let fetched = fetch_polled_history_tail(
                &client,
                None,
                0,
                tokio::time::Instant::now() + Duration::from_secs(5),
            )
            .await;
            server.abort();
            assert_eq!(requests.load(Ordering::SeqCst), 5);
            assert_eq!(fetched.first_observed_total_items, Some(100));
            assert_eq!(fetched.min_observed_total_items, Some(98));
            assert!(fetched.observed_rewind);

            let state = make_polled_state(false, Value::Null);
            let mut sync = make_polled_sync("c-final", None, 0);
            sync.daemon_epoch = "ep-1".to_string();
            sync.history.total_items = final_total;

            let mut tracker = BackgroundTracker::default();
            fetched.apply_to(&mut tracker, &sync, &state, &mut None);
            assert!(tracker.initialized);
            assert_eq!(tracker.initial_baseline_total_items, None);
            assert_eq!(tracker.last_raw_index, Some(final_total - 1));
            assert!(
                tracker.activity.is_turn_finalized("rep-98"),
                "replacement turn at 98..100 must be reconciled after 100 -> 98 -> {final_total}"
            );
            assert_eq!(
                tracker.activity.unread_completion(),
                final_outcome == "succeeded"
            );
            assert_eq!(tracker.activity.unread_error(), final_outcome == "failed");
            // Ensure base_items isn't flagged unused if final_items was cloned.
            base_items.clear();
        }
    }

    #[test]
    fn polled_history_same_epoch_equal_length_replacement_resets_and_reconciles() {
        let make_sync = |cursor: &str, total_items: u64| {
            let mut sync = make_polled_sync(cursor, None, 0);
            sync.daemon_epoch = "ep-1".to_string();
            sync.history.total_items = total_items;
            sync
        };
        let state = make_polled_state(false, Value::Null);
        let mut last_active = None;

        // 1. Poll a completed session through raw index 99 (50 turns: old-t0..old-t49).
        let original_items: Vec<Value> = (0..50u64)
            .flat_map(|i| {
                let tid = format!("old-t{i}");
                [
                    user_history_item(i * 2, &tid),
                    outcome_history_item(i * 2 + 1, &tid, "succeeded"),
                ]
            })
            .collect();
        let mut tracker = BackgroundTracker::default();
        let init_tail = make_history_tail(original_items.clone(), 100);
        apply_polled_activity_snapshot(
            &mut tracker,
            &make_sync("c1", 100),
            &state,
            0,
            false,
            Some(Ok(&init_tail)),
            &mut last_active,
        );
        assert!(tracker.initialized);
        assert_eq!(tracker.last_raw_index, Some(99));
        assert!(tracker.activity.is_turn_finalized("old-t49"));
        assert!(!tracker.activity.unread_completion());

        // 2. Rewind to index 90 WITHOUT restarting the daemon (same epoch "ep-1") and produce
        // 10 replacement items at indices 90..100 (total 100 again), ending with a failed turn.
        let mut replaced_items = original_items[..90].to_vec();
        for i in 45..50u64 {
            let tid = format!("rep-t{i}");
            replaced_items.push(user_history_item(i * 2, &tid));
            let result = if i == 49 { "failed" } else { "succeeded" };
            replaced_items.push(outcome_history_item(i * 2 + 1, &tid, result));
        }
        assert_eq!(replaced_items.len(), 100);

        // Case A: Single-page fresh poll detects mismatch at index 90 and reconciles 90..100.
        let mut single_page_tracker = tracker.clone();
        let sync_c2 = make_sync("c2", 100);
        assert!(
            !reconcile_tracker_for_sync_boundary(&mut single_page_tracker, &sync_c2),
            "same-epoch equal-length replacement does not trigger sync boundary reset"
        );
        let replaced_tail = make_history_tail(replaced_items.clone(), 100);
        apply_polled_activity_snapshot(
            &mut single_page_tracker,
            &sync_c2,
            &state,
            0,
            false,
            Some(Ok(&replaced_tail)),
            &mut last_active,
        );
        assert!(single_page_tracker.initialized);
        assert_eq!(single_page_tracker.last_raw_index, Some(99));
        assert_eq!(single_page_tracker.last_cursor, "c2");
        assert!(single_page_tracker.activity.is_turn_finalized("old-t0"));
        assert!(single_page_tracker.activity.is_turn_finalized("old-t44"));
        assert!(
            !single_page_tracker.activity.is_turn_finalized("old-t45"),
            "evicted pre-rewind turns must be cleared"
        );
        assert!(single_page_tracker.activity.is_turn_finalized("rep-t45"));
        assert!(single_page_tracker.activity.is_turn_finalized("rep-t49"));
        assert!(
            single_page_tracker.activity.unread_error(),
            "replacement failure at index 99 must surface unread_error"
        );

        // A subsequent identical poll must NOT re-trigger a mismatch once replacement
        // fingerprints are recorded.
        single_page_tracker
            .activity
            .apply(ActivityTransition::ClearNotifications);
        apply_polled_activity_snapshot(
            &mut single_page_tracker,
            &make_sync("c3", 100),
            &state,
            0,
            false,
            Some(Ok(&replaced_tail)),
            &mut last_active,
        );
        assert!(!single_page_tracker.activity.unread_error());
        assert!(!single_page_tracker.activity.unread_completion());

        // Case B: Multi-page scan where page 1 (0..80) matches the intact prefix and page 2
        // (80..100, initial_offset = 80) encounters the mismatch at index 90.
        let mut paged_tracker = tracker;
        let mut page1 = make_history_tail(replaced_items[..80].to_vec(), 100);
        page1.next_page = Some("cp-page-2".to_string());
        apply_polled_activity_snapshot(
            &mut paged_tracker,
            &sync_c2,
            &state,
            0,
            false,
            Some(Ok(&page1)),
            &mut last_active,
        );
        assert!(paged_tracker.initialized);
        assert_eq!(paged_tracker.history_next_page.as_deref(), Some("cp-page-2"));

        let page2 = make_history_tail(replaced_items[80..100].to_vec(), 100);
        apply_polled_activity_snapshot(
            &mut paged_tracker,
            &sync_c2,
            &state,
            80,
            false,
            Some(Ok(&page2)),
            &mut last_active,
        );
        assert!(!paged_tracker.initialized);
        assert!(paged_tracker.history_tail_incomplete);
        assert!(paged_tracker.history_next_page.is_none());
        assert_eq!(paged_tracker.initial_baseline_total_items, Some(90));

        // Next poll fetches fresh 0..100 and reconciles replacement items 90..100.
        apply_polled_activity_snapshot(
            &mut paged_tracker,
            &sync_c2,
            &state,
            0,
            false,
            Some(Ok(&replaced_tail)),
            &mut last_active,
        );
        assert!(paged_tracker.initialized);
        assert!(!paged_tracker.history_tail_incomplete);
        assert!(paged_tracker.activity.is_turn_finalized("rep-t49"));
        assert!(paged_tracker.activity.unread_error());
    }

    #[tokio::test]
    async fn unsubscribe_handoff_seeds_daemon_epoch_and_detects_equal_length_replacement() {
        let config = pt_sim::SimConfig::new()
            .with_seeded_turn("turn 1", pt_sim::ScriptedTurn::new().with_final_prose("ans 1"));
        let sim = pt_sim::SimDaemon::start(config).await.expect("start sim");
        let client = Arc::new(DaemonClient::new(
            sim.base_url(),
            pt_client::ZeroizingToken::new(sim.token().to_string()),
        ));
        let initial_sync = client.get_sync().await.expect("sync").value;
        let initial_epoch = initial_sync.daemon_epoch.clone();
        assert!(!initial_epoch.is_empty());

        let subscriber = SessionSubscriber::new(
            client.clone(),
            SessionMetadata::local("handoff-epoch", "/tmp/handoff-epoch"),
        );
        subscriber
            .load_baseline(SnapshotReplaceReason::Initial)
            .await
            .expect("load baseline");
        assert_eq!(subscriber.daemon_epoch(), initial_epoch);
        let initial_count = subscriber.known_history_count();
        assert!(initial_count >= 2);

        let entry = SubscriptionEntry {
            subscriber,
            control: None,
            task: tokio::spawn(async {}),
        };
        let mut tracker = stop_entry_returning_seed(entry);
        assert!(tracker.initialized);
        assert_eq!(
            tracker.last_daemon_epoch.as_deref(),
            Some(initial_epoch.as_str()),
            "unsubscribe handoff must seed last_daemon_epoch from the subscriber"
        );
        assert_eq!(tracker.history_offset, initial_count as u64);
        assert_eq!(tracker.last_raw_index, Some((initial_count - 1) as u64));

        // Before the first background poll, the daemon restarts under a new epoch with an
        // EQUAL history length. Epoch detection must reset stale progress and last_raw_index.
        let mut replaced_sync = make_polled_sync("c-replaced", None, 0);
        replaced_sync.daemon_epoch = format!("{initial_epoch}-restarted");
        replaced_sync.history.total_items = initial_count as u64;
        assert!(
            reconcile_tracker_for_sync_boundary(&mut tracker, &replaced_sync),
            "equal-length epoch replacement right after unsubscribe handoff must trigger reset"
        );
        assert!(!tracker.initialized);
        assert_eq!(tracker.history_offset, 0);
        assert_eq!(tracker.last_raw_index, None);

        // Replacement items at reused indices are processed cleanly under the new epoch.
        let mut replacement_items = vec![user_history_item(0, "replacement-t1")];
        for idx in 1..initial_count.saturating_sub(1) {
            replacement_items.push(json!({
                "raw_index": idx as u64,
                "lineage": "main",
                "prompt_id": "replacement-t1",
                "emitted_at": "2026-12-20T12:00:01Z",
                "attribution": { "provenance": "model", "secret_coverage": "none" },
                "body": {
                    "type": "assistant_message",
                    "blocks": [{ "type": "text", "text": { "text": "replacement reply", "truncated": false } }],
                }
            }));
        }
        replacement_items.push(outcome_history_item(
            (initial_count - 1) as u64,
            "replacement-t1",
            "succeeded",
        ));
        assert_eq!(replacement_items.len(), initial_count);
        let replacement_tail = make_history_tail(replacement_items, initial_count as u64);
        let state = make_polled_state(false, Value::Null);
        let mut last_active = None;
        apply_polled_activity_snapshot(
            &mut tracker,
            &replaced_sync,
            &state,
            0,
            false,
            Some(Ok(&replacement_tail)),
            &mut last_active,
        );
        assert!(tracker.initialized);
        assert_eq!(
            tracker.last_daemon_epoch.as_deref(),
            Some(replaced_sync.daemon_epoch.as_str())
        );
        assert!(tracker.activity.is_turn_finalized("replacement-t1"));

        sim.shutdown().await;
    }

    #[tokio::test]
    async fn client_mcp_control_propagates_http_failure_as_rpc_error() {
        use axum::{http::StatusCode, routing::post, Json, Router};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = DaemonClient::new(
            format!("http://{}", listener.local_addr().unwrap()),
            pt_client::ZeroizingToken::new("test".to_string()),
        );
        let server = tokio::spawn(async move {
            let app = Router::new().fallback(post(|| async {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({
                        "code": "mcp_control_failed",
                        "message": "failed to disable server",
                    })),
                )
            }));
            axum::serve(listener, app).await.unwrap();
        });

        let err = client_mcp_control(&client, "github", McpControlAction::Disable, None)
            .await
            .expect_err("MCP control HTTP error must propagate as RpcError");
        server.abort();
        assert_eq!(err.code, "mcp_control_failed");
        assert!(err.message.contains("failed to disable server"));
    }

    #[tokio::test]
    async fn polled_history_rewind_above_processed_boundary_preserves_progress_and_unseen_activity() {
        use axum::{http::StatusCode, routing::get, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        // 1. Initialize tracker with 100 processed items (turns base-t0..base-t49) and an
        // existing unread completion from turn base-t49.
        let base_items: Vec<Value> = (0..50u64)
            .flat_map(|i| {
                let tid = format!("base-t{i}");
                [
                    user_history_item(i * 2, &tid),
                    outcome_history_item(i * 2 + 1, &tid, "succeeded"),
                ]
            })
            .collect();
        let state = make_polled_state(false, Value::Null);
        let mut sync_100 = make_polled_sync("c-100", None, 0);
        sync_100.daemon_epoch = "ep-1".to_string();
        sync_100.history.total_items = 100;

        let mut tracker = BackgroundTracker::default();
        let init_tail = make_history_tail(base_items[..98].to_vec(), 98);
        let mut sync_98 = make_polled_sync("c-98", None, 0);
        sync_98.daemon_epoch = "ep-1".to_string();
        sync_98.history.total_items = 98;
        apply_polled_activity_snapshot(
            &mut tracker,
            &sync_98,
            &state,
            0,
            false,
            Some(Ok(&init_tail)),
            &mut None,
        );
        let tail_100 = make_history_tail(base_items.clone(), 100);
        apply_polled_activity_snapshot(
            &mut tracker,
            &sync_100,
            &state,
            0,
            false,
            Some(Ok(&tail_100)),
            &mut None,
        );
        assert!(tracker.initialized);
        assert_eq!(tracker.processed_boundary_items(), 100);
        assert!(
            tracker.activity.unread_completion(),
            "precondition: tracker already has unread completion before the unseen-tail rewind"
        );

        // 2. Next poll observes checkpoint total 110, which expires (410), and the fresh retry
        // reports 108 (unseen tail rewound from 110 -> 108, still above processed boundary 100).
        // Indices 100..108 contain 4 new turns ending with a failed outcome at 107.
        let mut items_108 = base_items.clone();
        for i in 50..54u64 {
            let tid = format!("new-t{i}");
            items_108.push(user_history_item(i * 2, &tid));
            let outcome = if i == 53 { "failed" } else { "succeeded" };
            items_108.push(outcome_history_item(i * 2 + 1, &tid, outcome));
        }
        assert_eq!(items_108.len(), 108);

        let page_110 = json!({
            "checkpoint_id": "cp-110",
            "expires_at": "2099-01-01T00:00:00Z",
            "total_items": 110,
            "truncated": false,
            "items": &base_items[..40],
            "next_page": "expired-110",
        });
        let page_108 = json!({
            "checkpoint_id": "cp-108",
            "expires_at": "2099-01-01T00:00:00Z",
            "total_items": 108,
            "truncated": false,
            "items": &items_108,
            "next_page": Value::Null,
        });

        let requests = Arc::new(AtomicUsize::new(0));
        let count = requests.clone();
        let handler = move |uri: axum::http::Uri| {
            let response = match (count.fetch_add(1, Ordering::SeqCst), uri.query()) {
                (0, Some("checkpoint=fresh")) => (StatusCode::OK, Json(page_110.clone())),
                (1, Some("checkpoint=expired-110")) => (
                    StatusCode::GONE,
                    Json(json!({"code": "checkpoint_expired", "message": "expired"})),
                ),
                (2, Some("checkpoint=fresh")) => (StatusCode::OK, Json(page_108.clone())),
                request => panic!("unexpected history request: {request:?}"),
            };
            async move { response }
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = DaemonClient::new(
            format!("http://{}", listener.local_addr().unwrap()),
            pt_client::ZeroizingToken::new("test".to_string()),
        );
        let server = tokio::spawn(async move {
            axum::serve(listener, Router::new().fallback(get(handler)))
                .await
                .unwrap();
        });

        let fetched = fetch_polled_history_tail(
            &client,
            None,
            0,
            tokio::time::Instant::now() + Duration::from_secs(5),
        )
        .await;
        server.abort();
        assert_eq!(requests.load(Ordering::SeqCst), 3);
        assert_eq!(fetched.min_observed_total_items, Some(108));
        assert!(fetched.observed_rewind);

        let mut sync_108 = make_polled_sync("c-108", None, 0);
        sync_108.daemon_epoch = "ep-1".to_string();
        sync_108.history.total_items = 108;

        // Case 2a: Rewind 110 -> 100 (equal to processed boundary) must preserve existing
        // unread completion instead of resetting the activity machine.
        let mut equal_boundary_tracker = tracker.clone();
        let equal_boundary_fetch = PolledHistoryFetch {
            result: Some(Ok(tail_100)),
            first_observed_total_items: Some(110),
            min_observed_total_items: Some(100),
            observed_rewind: true,
            effective_initial_offset: 0,
            invalidate_continuation: false,
        };
        equal_boundary_fetch.apply_to(&mut equal_boundary_tracker, &sync_100, &state, &mut None);
        assert!(equal_boundary_tracker.initialized);
        assert_eq!(equal_boundary_tracker.initial_baseline_total_items, None);
        assert!(
            equal_boundary_tracker.activity.unread_completion(),
            "existing unread completion must be preserved when rewind stays at processed boundary"
        );

        // Case 2b: Rewind 110 -> 108 (above processed boundary) must reconcile unseen outcomes
        // at indices 100..108 instead of installing 108 as a fresh baseline.
        fetched.apply_to(&mut tracker, &sync_108, &state, &mut None);
        assert!(tracker.initialized);
        assert_eq!(tracker.initial_baseline_total_items, None);
        assert_eq!(tracker.last_raw_index, Some(107));
        assert_eq!(tracker.processed_boundary_items(), 108);
        assert!(
            tracker.activity.unread_error(),
            "unseen failed outcome at index 107 must be reconciled instead of swallowed"
        );
        for i in 50..54u64 {
            assert!(
                tracker.activity.is_turn_finalized(&format!("new-t{i}")),
                "unseen turn new-t{i} in 100..108 must be finalized"
            );
        }

        // 3. Also verify that an uninitialized tracker with an established baseline (100)
        // does not advance initial_baseline_total_items to 108 on a 110 -> 108 rewind.
        let mut baseline_tracker = BackgroundTracker::default();
        baseline_tracker.initial_baseline_total_items = Some(100);
        baseline_tracker.last_daemon_epoch = Some("ep-1".to_string());
        fetched.apply_to(&mut baseline_tracker, &sync_108, &state, &mut None);
        assert!(baseline_tracker.initialized);
        assert_eq!(baseline_tracker.initial_baseline_total_items, None);
        assert!(
            baseline_tracker.activity.unread_error(),
            "unseen outcome at 107 must still be reconciled above baseline 100"
        );
        assert!(baseline_tracker.activity.is_turn_finalized("new-t50"));
        assert!(baseline_tracker.activity.is_turn_finalized("new-t53"));
    }

    #[tokio::test]
    async fn unsubscribe_handoff_detects_same_epoch_equal_length_replacement() {
        let config = pt_sim::SimConfig::new()
            .with_seeded_turn("turn 1", pt_sim::ScriptedTurn::new().with_final_prose("ans 1"))
            .with_seeded_turn("turn 2", pt_sim::ScriptedTurn::new().with_final_prose("ans 2"));
        let sim = pt_sim::SimDaemon::start(config).await.expect("start sim");
        let client = Arc::new(DaemonClient::new(
            sim.base_url(),
            pt_client::ZeroizingToken::new(sim.token().to_string()),
        ));
        let initial_sync = client.get_sync().await.expect("sync").value;
        let initial_epoch = initial_sync.daemon_epoch.clone();
        let initial_history = pt_client::fetch_history_tail(&client, 100)
            .await
            .expect("initial history");
        let original_items: Vec<Value> = initial_history
            .items()
            .map(|item| serde_json::to_value(item).expect("serialize history item"))
            .collect();
        let initial_count = original_items.len();
        assert!(initial_count >= 4);

        let subscriber = SessionSubscriber::new(
            client.clone(),
            SessionMetadata::local("handoff-same-epoch", "/tmp/handoff-same-epoch"),
        );
        subscriber
            .load_baseline(SnapshotReplaceReason::Initial)
            .await
            .expect("load baseline");
        assert_eq!(subscriber.daemon_epoch(), initial_epoch);
        assert_eq!(subscriber.known_history_count(), initial_count);
        assert_eq!(
            subscriber.history_item_fingerprints().len(),
            initial_count,
            "subscriber must retain per-index fingerprints for all loaded history items"
        );

        let entry = SubscriptionEntry {
            subscriber,
            control: None,
            task: tokio::spawn(async {}),
        };
        let mut tracker = stop_entry_returning_seed(entry);
        assert!(tracker.initialized);
        assert_eq!(tracker.last_daemon_epoch.as_deref(), Some(initial_epoch.as_str()));
        assert_eq!(tracker.processed_item_fingerprints.len(), initial_count);
        assert!(!tracker.activity.unread_error());

        // Before the first background poll, history rewinds and regrows to the EXACT same length
        // in the SAME daemon epoch, replacing the last two indices with a failed turn.
        let mut replaced_items = original_items[..initial_count - 2].to_vec();
        let rep_user_idx = (initial_count - 2) as u64;
        let rep_outcome_idx = (initial_count - 1) as u64;
        replaced_items.push(user_history_item(rep_user_idx, "same-epoch-rep"));
        replaced_items.push(outcome_history_item(rep_outcome_idx, "same-epoch-rep", "failed"));
        assert_eq!(replaced_items.len(), initial_count);

        let mut same_epoch_sync = make_polled_sync("c-same-epoch-rep", None, 0);
        same_epoch_sync.daemon_epoch = initial_epoch.clone();
        same_epoch_sync.history.total_items = initial_count as u64;

        assert!(
            !reconcile_tracker_for_sync_boundary(&mut tracker, &same_epoch_sync),
            "same-epoch equal-length replacement does not reset at sync boundary"
        );

        let replaced_tail = make_history_tail(replaced_items, initial_count as u64);
        let state = make_polled_state(false, Value::Null);
        let mut last_active = None;
        apply_polled_activity_snapshot(
            &mut tracker,
            &same_epoch_sync,
            &state,
            0,
            false,
            Some(Ok(&replaced_tail)),
            &mut last_active,
        );

        assert!(tracker.initialized);
        assert_eq!(tracker.last_cursor, "c-same-epoch-rep");
        assert_eq!(tracker.last_raw_index, Some((initial_count - 1) as u64));
        assert!(
            tracker.activity.is_turn_finalized("same-epoch-rep"),
            "replacement turn after unsubscribe handoff must be reconciled"
        );
        assert!(
            tracker.activity.unread_error(),
            "replacement failure after unsubscribe handoff must surface unread_error"
        );

        sim.shutdown().await;
    }

    #[tokio::test]
    async fn unsubscribe_handoff_seed_matches_atomic_subscriber_snapshot() {
        let config = pt_sim::SimConfig::new()
            .with_seeded_turn("turn 1", pt_sim::ScriptedTurn::new().with_final_prose("ans 1"))
            .with_seeded_turn("turn 2", pt_sim::ScriptedTurn::new().with_final_prose("ans 2"));
        let sim = pt_sim::SimDaemon::start(config).await.expect("start sim");
        let client = Arc::new(DaemonClient::new(
            sim.base_url(),
            pt_client::ZeroizingToken::new(sim.token().to_string()),
        ));
        let subscriber = SessionSubscriber::new(
            client,
            SessionMetadata::local("handoff-atomic", "/tmp/handoff-atomic"),
        );
        subscriber
            .load_baseline(SnapshotReplaceReason::Initial)
            .await
            .expect("load baseline");
        let expected = subscriber.handoff_snapshot();
        let entry = SubscriptionEntry {
            subscriber,
            control: None,
            task: tokio::spawn(async {}),
        };
        let tracker = stop_entry_returning_seed(entry);
        assert!(tracker.initialized);
        assert_eq!(tracker.last_cursor, expected.cursor);
        assert_eq!(
            tracker.last_daemon_epoch.as_deref(),
            Some(expected.daemon_epoch.as_str())
        );
        assert_eq!(tracker.history_offset, expected.history_offset);
        assert_eq!(tracker.processed_high_water_items, expected.history_offset);
        assert_eq!(tracker.last_raw_index, expected.last_raw_index);
        assert_eq!(
            tracker.processed_item_fingerprints,
            expected.history_item_fingerprints
        );
        assert_eq!(
            tracker.processed_item_fingerprints.len(),
            expected.known_history_count
        );

        sim.shutdown().await;
    }

    #[tokio::test]
    async fn sync_session_evidence_drops_rewound_subagent_evidence_on_evicted_turns() {
        let mut config = pt_sim::SimConfig::new();
        for idx in 1..=5 {
            config = config.with_seeded_turn(
                format!("prompt {idx}"),
                pt_sim::ScriptedTurn::new().with_final_prose(format!("answer {idx}")),
            );
        }
        let sim = pt_sim::SimDaemon::start(config).await.expect("start sim");
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-evict-evidence-{}",
            uuid::Uuid::new_v4()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        std::fs::create_dir_all(&state_dir).expect("state dir");
        std::fs::create_dir_all(&data_dir).expect("data dir");

        let core = Core::with_options(CoreOptions {
            app_mode: AppMode::Desktop,
            state_dir_override: Some(state_dir),
            polytoken_data_dir_override: Some(data_dir),
            polytoken_bin_override: Some(PathBuf::from("/nonexistent/polytoken")),
            ..CoreOptions::default()
        })
        .await
        .expect("create core");

        let session_key = format!("local:{}", sim.session_id());
        let client = pt_client::DaemonClient::new(
            sim.base_url(),
            sim.token().to_string().into(),
        );
        let metadata = pt_client::SessionMetadata::local(sim.session_id(), "/tmp/pt-evict-core");
        let subscriber = pt_client::SessionSubscriber::new(Arc::new(client), metadata)
            .with_max_retained_turns(2)
            .with_snapshot_window_turns(2);
        let _ = subscriber
            .load_baseline(pt_bridge::SnapshotReplaceReason::Initial)
            .await
            .expect("load baseline");
        assert_eq!(subscriber.evicted_turn_count(), 3);

        let surviving = subscriber.surviving_turns();
        assert_eq!(surviving.len(), 5);
        let turn0_prompt_id = surviving[0].1.clone();
        assert!(turn0_prompt_id.is_some());

        // Seed persisted store with a valid subagent entry on evicted turn 0 and a stale
        // rewound-branch subagent entry on evicted turn 1.
        core.inner
            .store
            .set_session_evidence(
                session_key.clone(),
                vec![
                    pt_bridge::EvidenceEntry {
                        call_id: Some("sub-valid-t0".to_string()),
                        prompt_id: turn0_prompt_id,
                        turn_index: 0,
                        kind: pt_bridge::EvidenceKind::Edit,
                        abs_path: "/tmp/pt-evict-core/valid-t0.rs".to_string(),
                        diff_preview: None,
                        subagent_id: Some("sub-0".to_string()),
                    },
                    pt_bridge::EvidenceEntry {
                        call_id: Some("sub-stale-t1".to_string()),
                        prompt_id: Some("p1-rewound-old-branch".to_string()),
                        turn_index: 1,
                        kind: pt_bridge::EvidenceKind::Edit,
                        abs_path: "/tmp/pt-evict-core/stale-t1.rs".to_string(),
                        diff_preview: None,
                        subagent_id: Some("sub-1".to_string()),
                    },
                ],
            )
            .await
            .expect("seed persisted evidence");

        sync_session_evidence(&core.inner, &session_key, &subscriber, true, false)
            .await
            .expect("sync evidence");

        let stored = core.inner.store.session_evidence(&session_key);
        let stored_ids: Vec<&str> = stored
            .iter()
            .filter_map(|e| e.call_id.as_deref())
            .collect();
        assert!(
            stored_ids.contains(&"sub-valid-t0"),
            "valid evicted turn 0 subagent evidence must survive sync: {stored:?}"
        );
        assert!(
            !stored_ids.contains(&"sub-stale-t1"),
            "rewound subagent evidence on evicted turn 1 must be dropped during sync: {stored:?}"
        );

        sim.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn updater_rpcs_default_to_disabled_without_handlers() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-updater-default-{}",
            uuid::Uuid::new_v4()
        ));
        let core = Core::with_options(CoreOptions {
            state_dir_override: Some(tmp.join("state")),
            polytoken_data_dir_override: Some(tmp.join("data")),
            polytoken_config_dir_override: Some(tmp.join("config")),
            ..CoreOptions::default()
        })
        .await
        .expect("core init");

        let state_res = core.rpc(json!({ "type": "get_update_state" })).await;
        assert_eq!(state_res["ok"], json!(true));
        let snap: UpdateStateSnapshot =
            serde_json::from_value(state_res["data"].clone()).expect("decode state");
        assert_eq!(snap.status, UpdateStatus::Disabled);
        assert_eq!(snap.current_version, env!("CARGO_PKG_VERSION"));

        let check_res = core.rpc(json!({ "type": "check_for_update" })).await;
        assert_eq!(check_res["ok"], json!(true));
        let check_snap: UpdateStateSnapshot =
            serde_json::from_value(check_res["data"].clone()).expect("decode check");
        assert_eq!(check_snap.status, UpdateStatus::Disabled);

        let install_res = core.rpc(json!({ "type": "install_update" })).await;
        assert_eq!(install_res["ok"], json!(false));
        assert_eq!(install_res["error"]["code"], json!("updater_disabled"));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn updater_rpcs_route_callbacks_and_forward_events() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-updater-callbacks-{}",
            uuid::Uuid::new_v4()
        ));
        let shared_state = Arc::new(StdMutex::new(UpdateStateSnapshot {
            state_revision: 1,
            current_version: "0.1.0".to_string(),
            commit_sha: Some("deadbee".to_string()),
            status: UpdateStatus::Idle,
            disabled_reason: None,
            target_version: None,
            progress_percent: None,
            downloaded_bytes: None,
            total_bytes: None,
            error: None,
        }));

        let get_state = Arc::clone(&shared_state);
        let check_state = Arc::clone(&shared_state);
        let install_state = Arc::clone(&shared_state);
        let core = Core::with_options(CoreOptions {
            state_dir_override: Some(tmp.join("state")),
            polytoken_data_dir_override: Some(tmp.join("data")),
            polytoken_config_dir_override: Some(tmp.join("config")),
            on_get_update_state: Some(Arc::new(move || get_state.lock().unwrap().clone())),
            on_check_for_update: Some(Arc::new(move || {
                let mut s = check_state.lock().unwrap();
                s.status = UpdateStatus::Available;
                s.target_version = Some("0.1.1".to_string());
                Ok(s.clone())
            })),
            on_install_update: Some(Arc::new(move || {
                let mut s = install_state.lock().unwrap();
                s.status = UpdateStatus::Error;
                s.error = Some("network timeout".to_string());
                Ok(s.clone())
            })),
            ..CoreOptions::default()
        })
        .await
        .expect("core init");

        let mut rx = core.subscribe();

        let res = core.rpc(json!({ "type": "get_update_state" })).await;
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["data"]["status"], json!("idle"));
        assert_eq!(res["data"]["commit_sha"], json!("deadbee"));

        let res = core.rpc(json!({ "type": "check_for_update" })).await;
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["data"]["status"], json!("available"));
        assert_eq!(res["data"]["target_version"], json!("0.1.1"));

        let res = core.rpc(json!({ "type": "install_update" })).await;
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["data"]["status"], json!("error"));
        assert_eq!(res["data"]["error"], json!("network timeout"));

        let emitted = UpdateStateSnapshot {
            state_revision: 4,
            current_version: "0.1.0".to_string(),
            commit_sha: Some("deadbee".to_string()),
            status: UpdateStatus::Downloading,
            disabled_reason: None,
            target_version: Some("0.1.1".to_string()),
            progress_percent: Some(55),
            downloaded_bytes: Some(550),
            total_bytes: Some(1000),
            error: None,
        };
        core.emit_update_state_changed(emitted.clone());

        let event = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let val = rx.recv().await.expect("recv event");
                if val["type"] == json!("update_state_changed") {
                    return val;
                }
            }
        })
        .await
        .expect("timed out waiting for update_state_changed");
        assert_eq!(event["state"]["status"], json!("downloading"));
        assert_eq!(event["state"]["progress_percent"], json!(55));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn subagent_history_cache_evicts_lru_entries_to_stay_within_byte_budget() {
        let payload = "x".repeat(2_000);
        let msg = |prompt_id: &str| {
            vec![json!({
                "type": "user",
                "prompt_id": prompt_id,
                "emitted_at": "2026-12-24T10:00:00Z",
                "content": payload
            })]
        };

        // Measure a single entry's approximate size so the budget fits exactly 2 entries.
        let mut probe = pt_client::SubagentHistoryProjector::new("probe");
        let _ = probe.apply_page(&msg("p0"), 0, false);
        let one_entry_bytes = probe.approx_bytes();

        let mut cache = SubagentHistoryCache::with_limits(
            64,
            one_entry_bytes * 2 + 256,
            one_entry_bytes * 2,
        );

        let key_a = ("s1".to_string(), "sub-a".to_string());
        let key_b = ("s1".to_string(), "sub-b".to_string());
        let key_c = ("s1".to_string(), "sub-c".to_string());

        let r_a = cache.project_page(key_a.clone(), "sub-a", 0, &msg("pa"), false);
        assert!(r_a.cumulative && !r_a.unchanged);
        let r_b = cache.project_page(key_b.clone(), "sub-b", 0, &msg("pb"), false);
        assert!(r_b.cumulative && !r_b.unchanged);
        assert_eq!(cache.entries.len(), 2);

        // Touch sub-a via an empty continuation poll -> returns unchanged=true with empty items
        // and makes sub-b the LRU entry.
        let poll_a = cache.project_page(key_a.clone(), "sub-a", 1, &[], false);
        assert!(poll_a.cumulative);
        assert!(poll_a.unchanged);
        assert_eq!(poll_a.message_count, 0);
        assert!(poll_a.items.is_empty());

        // Inserting sub-c exceeds the 2-entry byte budget and must evict sub-b (LRU), keeping sub-a.
        let r_c = cache.project_page(key_c.clone(), "sub-c", 0, &msg("pc"), false);
        assert!(r_c.cumulative && !r_c.unchanged);
        assert!(cache.entries.contains_key(&key_a));
        assert!(!cache.entries.contains_key(&key_b));
        assert!(cache.entries.contains_key(&key_c));
        assert!(cache.total_bytes <= cache.max_total_bytes);
        let summed: usize = cache.entries.values().map(|e| e.approx_bytes).sum();
        assert_eq!(cache.total_bytes, summed);
    }

    #[test]
    fn subagent_history_returns_unmatched_results_after_lru_or_oversized_input() {
        let key = ("session".to_string(), "sub".to_string());
        let result = json!({
            "type": "tool_result", "prompt_id": "p", "emitted_at": "2026-12-24T10:00:01Z",
            "results": [{"tool_use_id": "tu", "content": {"text": "failed"}, "is_error": true}]
        });
        for oversized in [false, true] {
            let mut cache = SubagentHistoryCache::with_limits(
                1,
                MAX_SUBAGENT_HISTORY_CACHE_BYTES,
                MAX_SUBAGENT_HISTORY_CACHE_ENTRY_BYTES,
            );
            // Two retained Value arrays exceed 4 MiB even though their JSON is under 500 KiB.
            let count = if oversized { 90_000 } else { 1 };
            let call = json!({
                "type": "assistant", "prompt_id": "p", "emitted_at": "2026-12-24T10:00:00Z",
                "blocks": [{"type": "tool_use", "id": "tu", "name": "custom",
                            "input": {"values": vec![Value::Null; count]}}]
            });
            let first = cache.project_page(key.clone(), "sub", 0, &[call], true);
            assert!(first.unmatched_tool_results.is_empty());
            if !oversized {
                assert!(cache.entries.contains_key(&key));
                cache.project_page(("session".into(), "other".into()), "other", 0, &[], false);
            }
            assert!(!cache.entries.contains_key(&key));
            let page =
                cache.project_page(key.clone(), "sub", 1, std::slice::from_ref(&result), false);
            assert!(!page.cumulative);
            assert_eq!(page.unmatched_tool_results.len(), 1);
            let update = &page.unmatched_tool_results[0];
            assert_eq!(update.prompt_id, "p");
            assert_eq!(update.tool_use_id, "tu");
            assert_eq!(update.is_error, Some(true));
            assert_eq!(update.output_text.as_deref(), Some("failed"));
        }
    }

    #[test]
    fn subagent_history_cache_bounds_single_entry_growth_gracefully() {
        let small_msg = vec![json!({
            "type": "user",
            "prompt_id": "p-grow",
            "emitted_at": "2026-12-24T10:00:00Z",
            "content": "start"
        })];
        let large_msg = vec![json!({
            "type": "assistant",
            "prompt_id": "p-grow",
            "emitted_at": "2026-12-24T10:00:01Z",
            "blocks": [{ "type": "text", "text": "y".repeat(8_000) }]
        })];

        let mut probe = pt_client::SubagentHistoryProjector::new("sub-grow");
        let _ = probe.apply_page(&small_msg, 0, true);
        let small_bytes = probe.approx_bytes();

        let mut cache = SubagentHistoryCache::with_limits(
            64,
            small_bytes + 4_000,
            small_bytes + 2_000,
        );
        let key = ("s1".to_string(), "sub-grow".to_string());

        let p0 = cache.project_page(key.clone(), "sub-grow", 0, &small_msg, true);
        assert!(p0.cumulative && !p0.unchanged);
        assert!(cache.entries.contains_key(&key));

        // Continuation page pushes this single entry past max_entry_bytes:
        // response is still accurate and cumulative, but entry is evicted instead of growing unboundedly.
        let p1 = cache.project_page(key.clone(), "sub-grow", 1, &large_msg, false);
        assert!(p1.cumulative);
        assert!(!p1.unchanged);
        assert_eq!(p1.items.len(), 1);
        assert!(!cache.entries.contains_key(&key));
        assert_eq!(cache.total_bytes, 0);

        // Subsequent poll after eviction falls back cleanly to standalone page projection.
        let p2 = cache.project_page(key, "sub-grow", 2, &[], false);
        assert!(!p2.cumulative);
        assert!(!p2.unchanged);
        assert!(p2.items.is_empty());
    }

    #[test]
    fn running_and_unverified_daemon_risk_preserve_cached_items_and_uncertainty() {
        let mut summary = SessionSummary {
            session_key: "local:s1".to_string(),
            host_id: "local".to_string(),
            remote_host_label: None,
            session_id: "s1".to_string(),
            project_path: "/tmp/project".to_string(),
            project_name: "project".to_string(),
            title: "Cached job".to_string(),
            starred: false,
            started_at: None,
            last_active_at_ms: None,
            last_user_prompt_at_ms: None,
            latest_fyi: None,
            harness_type: None,
            lifecycle: SessionLifecycleState::Live,
            activity: SessionActivitySummary {
                turn_in_flight: false,
                active_job_count: 1,
                active_service_count: 0,
                waiting_interrogative: None,
                unread_completion: false,
                unread_error: false,
                discreet_error: None,
                error_domains: pt_bridge::SessionErrorDomains::default(),
            },
            warm_cache: WarmCacheStatus::UnknownOrCold { pause_reason: None },
            archive_risk: ArchiveRiskSummary {
                requires_double_confirm: true,
                at_risk_items: vec![
                    "1 running job".to_string(),
                    "shutdown unconfirmed (timeout)".to_string(),
                ],
            },
        };

        let running = running_daemon_risk(&summary);
        assert!(running.requires_double_confirm);
        assert_eq!(
            running.at_risk_items,
            vec![
                "1 running job".to_string(),
                "shutdown unconfirmed (timeout)".to_string(),
            ]
        );

        // Existing uncertainty marker is preserved without adding a duplicate marker.
        let already_unverified = unverified_daemon_risk(&summary);
        assert!(already_unverified.requires_double_confirm);
        assert_eq!(already_unverified.at_risk_items, running.at_risk_items);

        // Without an existing uncertainty marker, cached concrete items are preserved
        // alongside the unverified daemon marker.
        summary.archive_risk = ArchiveRiskSummary {
            requires_double_confirm: true,
            at_risk_items: vec!["1 running job".to_string()],
        };
        let fallback = unverified_daemon_risk(&summary);
        assert!(fallback.requires_double_confirm);
        assert_eq!(
            fallback.at_risk_items,
            vec![
                "1 running job".to_string(),
                UNVERIFIED_DAEMON_RISK.to_string(),
            ]
        );
    }

    async fn setup_reap_test_core_with_opts(
        session_id: &str,
        threshold: Duration,
        interval: Duration,
        auto_reap_enabled: bool,
        register_as_managed: bool,
    ) -> (PathBuf, Core, pt_sim::SimDaemonHandle, String) {
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-auto-reap-{}-{}",
            session_id,
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Reap test session"),
        )
        .await
        .expect("start sim");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Core::with_options(CoreOptions {
            state_dir_override: Some(state_dir),
            polytoken_data_dir_override: Some(data_dir),
            idle_daemon_auto_reap_enabled: auto_reap_enabled,
            idle_daemon_reap_threshold_override: Some(threshold),
            idle_daemon_reap_interval_override: Some(interval),
            ..CoreOptions::default()
        })
        .await
        .expect("start core");

        if register_as_managed {
            let discovered = core
                .inner
                .local
                .discover_session_by_id(session_id)
                .await
                .expect("discover local session")
                .expect("sim session should be discoverable");
            core.inner.register_managed_local_daemon(&discovered, 0, None);
        }

        let session_key = format!("local:{session_id}");
        (tmp, core, handle, session_key)
    }

    async fn setup_reap_test_core(
        session_id: &str,
        threshold: Duration,
        interval: Duration,
    ) -> (PathBuf, Core, pt_sim::SimDaemonHandle, String) {
        setup_reap_test_core_with_opts(session_id, threshold, interval, true, true).await
    }

    #[tokio::test]
    async fn auto_reap_is_disabled_by_default_in_core_options() {
        assert!(
            !CoreOptions::default().idle_daemon_auto_reap_enabled,
            "idle_daemon_auto_reap_enabled must default to false"
        );

        let (tmp, core, handle, _session_key) = setup_reap_test_core_with_opts(
            "0reapdef01",
            Duration::from_millis(40),
            Duration::from_millis(15),
            false,
            true,
        )
        .await;

        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
        assert!(
            !handle.controller().terminated(),
            "default CoreOptions must never auto-reap even an idle managed daemon"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn auto_reap_leaves_externally_discovered_daemon_untouched() {
        let (tmp, core, handle, _session_key) = setup_reap_test_core_with_opts(
            "0reapext01",
            Duration::from_millis(40),
            Duration::from_millis(15),
            true,
            false,
        )
        .await;

        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
        assert!(
            !handle.controller().terminated(),
            "externally discovered local daemon must never be auto-reaped"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn private_outcome_makes_polled_session_unread_archivable_and_reapable() {
        let (tmp, core, handle, key) = setup_reap_test_core(
            "0private01",
            Duration::from_millis(50),
            Duration::from_secs(60),
        ).await;
        let controller = handle.controller();
        controller.run_scripted_turn(
            pt_sim::ScriptedTurn::new()
                .with_user_prompt("hello")
                .without_turn_outcome()
                .leave_open(),
        );
        refresh_local_fleet(&core.inner, false).await.unwrap();
        assert!(core.inner.fleet.lock().await.sessions[&key].summary.activity.turn_in_flight);
        controller.finish_without_public_outcome("hi");
        refresh_local_fleet(&core.inner, false).await.unwrap();
        {
            let fleet = core.inner.fleet.lock().await;
            let summary = &fleet.sessions[&key].summary;
            assert!(!summary.activity.turn_in_flight);
            assert!(summary.activity.unread_completion);
            assert!(!summary.archive_risk.requires_double_confirm);
            assert!(summary.archive_risk.at_risk_items.is_empty());
            assert_eq!(fleet.bg_trackers[&key].history_offset, 2);
        }
        tokio::time::sleep(Duration::from_millis(90)).await;
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 1);
        assert!(controller.terminated());
        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(tmp);
    }

    #[tokio::test]
    async fn auto_reap_stops_idle_unviewed_local_daemon_without_archiving() {
        let (tmp, core, handle, session_key) = setup_reap_test_core(
            "0reapidle01",
            Duration::from_millis(60),
            Duration::from_millis(20),
        )
        .await;

        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        let mut observed_stopped = false;
        while tokio::time::Instant::now() < deadline {
            if handle.controller().terminated() {
                let boot = core.rpc(json!({ "type": "get_bootstrap" })).await;
                if boot["ok"] == json!(true)
                    && boot["data"]["sessions"]
                        .as_array()
                        .and_then(|arr| arr.iter().find(|s| s["session_key"] == json!(session_key)))
                        .is_some_and(|s| s["lifecycle"] == json!("stopped"))
                {
                    observed_stopped = true;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            handle.controller().terminated(),
            "idle unviewed local daemon should be auto-reaped after threshold"
        );
        assert!(
            observed_stopped,
            "reaped session should transition to stopped after exit verification"
        );

        let _ = refresh_local_fleet(&core.inner, false).await;
        let boot = core.rpc(json!({ "type": "get_bootstrap" })).await;
        assert_eq!(boot["ok"], json!(true));
        let sessions = boot["data"]["sessions"].as_array().expect("sessions array");
        let entry = sessions
            .iter()
            .find(|s| s["session_key"] == json!(session_key))
            .expect("reaped session must remain unarchived in sidebar working set");
        assert_eq!(entry["lifecycle"], json!("stopped"));
        let archived = boot["data"]["archived_recent"]
            .as_array()
            .expect("archived_recent array");
        assert!(
            !archived.iter().any(|s| s["session_key"] == json!(session_key)),
            "auto-reap must never archive the session"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn auto_reap_does_not_reap_currently_subscribed_session() {
        let (tmp, core, handle, session_key) = setup_reap_test_core(
            "0reapsub01",
            Duration::from_millis(60),
            Duration::from_millis(20),
        )
        .await;

        let sub = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(sub["ok"], json!(true), "subscribe failed: {sub}");

        tokio::time::sleep(Duration::from_millis(160)).await;
        let reaped = sweep_idle_local_daemons(&core.inner).await;
        assert_eq!(reaped, 0);
        assert!(
            !handle.controller().terminated(),
            "currently subscribed/viewed daemon must never be reaped"
        );

        let unsub = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(unsub["ok"], json!(true), "unsubscribe failed: {unsub}");

        // Wait for threshold after unsubscribe; daemon should now be reaped.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while !handle.controller().terminated() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            handle.controller().terminated(),
            "daemon should be reaped after unsubscribing and waiting past threshold"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn auto_reap_does_not_reap_daemon_with_active_turn_job_service_or_interrogative() {
        // 1. Active turn
        {
            let (tmp, core, handle, _key) = setup_reap_test_core(
                "0reapturn01",
                Duration::from_millis(50),
                Duration::from_secs(60),
            )
            .await;
            handle
                .controller()
                .run_scripted_turn(pt_sim::ScriptedTurn::from("working").leave_open());
            tokio::time::sleep(Duration::from_millis(80)).await;
            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
            assert!(
                !handle.controller().terminated(),
                "active turn must prevent auto-reap"
            );
            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }

        // 2. Active background job
        {
            let (tmp, core, handle, _key) = setup_reap_test_core(
                "0reapjob01",
                Duration::from_millis(50),
                Duration::from_secs(60),
            )
            .await;
            handle.controller().add_job("job-1", "shell", "running", "");
            tokio::time::sleep(Duration::from_millis(80)).await;
            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
            assert!(
                !handle.controller().terminated(),
                "active job must prevent auto-reap"
            );
            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }

        // 3. Active background service
        {
            let (tmp, core, handle, _key) = setup_reap_test_core(
                "0reapsvc01",
                Duration::from_millis(50),
                Duration::from_secs(60),
            )
            .await;
            handle
                .controller()
                .add_job("svc-1", "service", "running", "");
            tokio::time::sleep(Duration::from_millis(80)).await;
            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
            assert!(
                !handle.controller().terminated(),
                "active service must prevent auto-reap"
            );
            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }

        // 4. Pending interrogative
        {
            let (tmp, core, handle, _key) = setup_reap_test_core(
                "0reapint01",
                Duration::from_millis(50),
                Duration::from_secs(60),
            )
            .await;
            handle
                .controller()
                .register_interrogative(pt_sim::ScriptedInterrogative::ask_user_question(
                    "Proceed?",
                ));
            tokio::time::sleep(Duration::from_millis(80)).await;
            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
            assert!(
                !handle.controller().terminated(),
                "pending interrogative must prevent auto-reap"
            );
            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }
    }

    #[tokio::test]
    async fn auto_reap_does_not_reap_daemon_with_active_tui_attachment() {
        let (tmp, core, handle, _key) = setup_reap_test_core(
            "0reaptui01",
            Duration::from_millis(50),
            Duration::from_secs(60),
        )
        .await;

        handle.controller().set_tui_attachment(Some(pt_wire::TuiAttachmentSnapshot {
            active_pid: 4242,
            active_process_start_token: Some(99),
            active_terminal_label: Some("ttys001".to_string()),
            expires_at: "2099-01-01T00:00:00Z".to_string(),
            last_seen_at: "2026-12-25T00:00:00Z".to_string(),
            unknown_fields: BTreeMap::new(),
        }));

        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
        assert!(
            !handle.controller().terminated(),
            "active /tui-attachment lease must prevent auto-reap"
        );

        // Once the TUI attachment lease is released, the next sweep reaps the idle daemon.
        handle.controller().set_tui_attachment(None);
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 1);
        assert!(
            handle.controller().terminated(),
            "idle daemon should be reaped once TUI attachment lease is cleared"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn auto_reap_does_not_reap_when_pre_reap_probe_fails() {
        let (tmp, core, handle, _key) = setup_reap_test_core(
            "0reapfail01",
            Duration::from_millis(50),
            Duration::from_secs(60),
        )
        .await;

        handle.controller().fail_next_tui_attachment_reads(10);

        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
        assert!(
            !handle.controller().terminated(),
            "failed pre-reap verification probe must never reap the daemon"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn auto_reap_skips_and_records_diagnostics_on_unknown_wire_fields_unknown_job_status_or_sync_activity() {
        // 1. Unknown field on /tui-attachment (with active: None)
        {
            let (tmp, core, handle, session_key) = setup_reap_test_core(
                "0reapunk01",
                Duration::from_millis(40),
                Duration::from_secs(60),
            )
            .await;
            let mut extra = BTreeMap::new();
            extra.insert("future_lease_mode".to_string(), json!("shared"));
            handle.controller().set_tui_attachment_extra_fields(extra);

            tokio::time::sleep(Duration::from_millis(70)).await;
            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
            assert!(
                !handle.controller().terminated(),
                "unknown /tui-attachment wire field must prevent auto-reap"
            );
            let diag = core
                .idle_reap_diagnostic(&session_key)
                .expect("unknown /tui-attachment field must record inspectable diagnostic");
            assert!(
                diag.contains("/tui-attachment")
                    && diag.contains("unhandled_fields")
                    && diag.contains("future_lease_mode"),
                "expected /tui-attachment, unhandled_fields, and future_lease_mode in diagnostic, got: {diag}"
            );

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }

        // 2. Unknown field on /sync
        {
            let (tmp, core, handle, session_key) = setup_reap_test_core(
                "0reapunk02",
                Duration::from_millis(40),
                Duration::from_secs(60),
            )
            .await;
            let mut extra = BTreeMap::new();
            extra.insert("future_activity_flag".to_string(), json!(true));
            handle.controller().set_sync_extra_fields(extra);

            tokio::time::sleep(Duration::from_millis(70)).await;
            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
            assert!(
                !handle.controller().terminated(),
                "unknown /sync wire field must prevent auto-reap"
            );
            let diag = core
                .idle_reap_diagnostic(&session_key)
                .expect("unknown /sync field must record inspectable diagnostic");
            assert!(
                diag.contains("/sync")
                    && diag.contains("unhandled_fields")
                    && diag.contains("future_activity_flag"),
                "expected /sync, unhandled_fields, and future_activity_flag in diagnostic, got: {diag}"
            );

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }

        // 3. Unrecognized non-terminal job status (not in job_is_active and not terminal)
        {
            let (tmp, core, handle, session_key) = setup_reap_test_core(
                "0reapunk03",
                Duration::from_millis(40),
                Duration::from_secs(60),
            )
            .await;
            handle
                .controller()
                .add_job("svc-unknown", "service", "paused", "");

            tokio::time::sleep(Duration::from_millis(70)).await;
            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
            assert!(
                !handle.controller().terminated(),
                "unrecognized non-terminal job status must prevent auto-reap"
            );
            let diag = core
                .idle_reap_diagnostic(&session_key)
                .expect("unrecognized job status must record inspectable diagnostic");
            assert!(
                diag.contains("paused"),
                "expected unrecognized status in diagnostic, got: {diag}"
            );

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }

        // 4. /sync reports non-idle turn phase even when /state.turn_in_flight is false
        {
            let (tmp, core, handle, _session_key) = setup_reap_test_core(
                "0reapunk04",
                Duration::from_millis(40),
                Duration::from_secs(60),
            )
            .await;
            handle
                .controller()
                .set_sync_turn_phase_override(Some("streaming".to_string()));

            tokio::time::sleep(Duration::from_millis(70)).await;
            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
            assert!(
                !handle.controller().terminated(),
                "non-idle /sync turn phase must prevent auto-reap"
            );

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }
    }

    #[tokio::test]
    async fn auto_reap_does_not_count_unconfirmed_shutdown_or_force_kill_alive_daemon() {
        // 1. Daemon acknowledges /terminate but stays alive on HTTP + process
        {
            let (tmp, core, handle, session_key) = setup_reap_test_core(
                "0reapign01",
                Duration::from_millis(40),
                Duration::from_secs(60),
            )
            .await;
            handle
                .controller()
                .set_terminate_behavior(pt_sim::SimTerminateBehavior::Ignore);

            tokio::time::sleep(Duration::from_millis(70)).await;
            let reaped = sweep_idle_local_daemons(&core.inner).await;
            assert_eq!(
                reaped, 0,
                "acknowledged-but-alive daemon must not be counted as reaped"
            );
            assert!(
                handle.controller().terminated(),
                "terminate should have been requested"
            );
            let diag = core
                .idle_reap_diagnostic(&session_key)
                .expect("failed shutdown verification must record inspectable diagnostic");
            assert!(
                diag.contains("failed"),
                "expected failure diagnostic, got: {diag}"
            );

            // Stopping/reaping reservation must be cleared cleanly and session remains live with error.
            let boot = core.rpc(json!({ "type": "get_bootstrap" })).await;
            assert_eq!(boot["ok"], json!(true));
            let entry = boot["data"]["sessions"]
                .as_array()
                .expect("sessions array")
                .iter()
                .find(|s| s["session_key"] == json!(session_key))
                .expect("session should remain in fleet");
            assert_eq!(entry["lifecycle"], json!("live"));
            assert!(
                entry["activity"]["discreet_error"]
                    .as_str()
                    .is_some_and(|e| e.contains("idle auto-reap failed")),
                "session should expose inspectable discreet_error: {entry}"
            );
            assert!(
                !core.inner.fleet.lock().await.is_session_reaping(&session_key),
                "reaping reservation must be cleared after unconfirmed shutdown"
            );

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }

        // 2. Daemon acknowledges /terminate, closes HTTP, but keeps companion process running
        {
            let (tmp, core, handle, session_key) = setup_reap_test_core(
                "0reapkeep01",
                Duration::from_millis(40),
                Duration::from_secs(60),
            )
            .await;
            handle
                .controller()
                .set_terminate_behavior(pt_sim::SimTerminateBehavior::CloseHttpKeepProcess);

            tokio::time::sleep(Duration::from_millis(70)).await;
            let reaped = sweep_idle_local_daemons(&core.inner).await;
            assert_eq!(
                reaped, 0,
                "HTTP-closed/process-alive daemon must not be counted as reaped"
            );
            let diag = core
                .idle_reap_diagnostic(&session_key)
                .expect("uncertain shutdown verification must record inspectable diagnostic");
            assert!(
                diag.contains("uncertain"),
                "expected uncertain diagnostic, got: {diag}"
            );

            // Process must NOT have been force-killed with SIGKILL.
            let runtime = current_runtime(&core.inner, &session_key)
                .await
                .expect("runtime still present");
            let presence = probe_runtime_presence(&core.inner, &runtime).await;
            assert!(
                matches!(presence, HostDaemonPresence::Present { .. }),
                "reaper must not force-kill companion process; presence was: {presence:?}"
            );
            assert!(
                !core.inner.fleet.lock().await.is_session_reaping(&session_key),
                "reaping reservation must be cleared after uncertain shutdown"
            );

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }
    }

    #[tokio::test]
    async fn auto_reap_lifecycle_reservation_coordinates_with_concurrent_subscribe() {
        // Case A: subscribe_session arrives right before reap reserves `reaping_sessions`
        // -> subscribe wins, reaper aborts without terminating.
        {
            let (tmp, core, handle, session_key) = setup_reap_test_core(
                "0reaprace01",
                Duration::from_millis(40),
                Duration::from_secs(60),
            )
            .await;

            let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
            let (release_tx, release_rx) = tokio::sync::oneshot::channel();
            let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
            let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
            *core.inner.test_reap_before_reserve.lock().unwrap() = Some(Arc::new(move |_key| {
                let entered_tx = Arc::clone(&entered_tx);
                let release_rx = Arc::clone(&release_rx);
                Box::pin(async move {
                    if let Some(tx) = entered_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    let rx = release_rx.lock().await.take();
                    if let Some(rx) = rx {
                        let _ = rx.await;
                    }
                })
            }));

            tokio::time::sleep(Duration::from_millis(70)).await;
            let sweep_inner = Arc::clone(&core.inner);
            let sweep_task = tokio::spawn(async move { sweep_idle_local_daemons(&sweep_inner).await });

            entered_rx.await.expect("reaper should reach pre-reserve hook");
            let sub = core
                .rpc(json!({
                    "type": "subscribe_session",
                    "session_key": session_key,
                    "client_epoch": 1,
                    "generation": 1,
                }))
                .await;
            assert_eq!(sub["ok"], json!(true), "subscribe should succeed: {sub}");

            let _ = release_tx.send(());
            let reaped = sweep_task.await.expect("sweep task");
            assert_eq!(
                reaped, 0,
                "reaper must abort when subscribe_session acquires ownership before reservation"
            );
            assert!(
                !handle.controller().terminated(),
                "daemon must not be terminated after concurrent subscribe"
            );

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }

        // Case B: subscribe_session arrives AFTER reap reserves `reaping_sessions`
        // -> subscribe awaits reap resolution and observes clean Stopped snapshot.
        {
            let (tmp, core, handle, session_key) = setup_reap_test_core(
                "0reaprace02",
                Duration::from_millis(40),
                Duration::from_secs(60),
            )
            .await;

            let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
            let (release_tx, release_rx) = tokio::sync::oneshot::channel();
            let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
            let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
            *core.inner.test_reap_after_reservation.lock().unwrap() = Some(Arc::new(move |_key| {
                let entered_tx = Arc::clone(&entered_tx);
                let release_rx = Arc::clone(&release_rx);
                Box::pin(async move {
                    if let Some(tx) = entered_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    let rx = release_rx.lock().await.take();
                    if let Some(rx) = rx {
                        let _ = rx.await;
                    }
                })
            }));

            tokio::time::sleep(Duration::from_millis(70)).await;
            let sweep_inner = Arc::clone(&core.inner);
            let sweep_task = tokio::spawn(async move { sweep_idle_local_daemons(&sweep_inner).await });

            entered_rx
                .await
                .expect("reaper should reach post-reservation hook");

            let sub = {
                let sub_fut = core.rpc(json!({
                    "type": "subscribe_session",
                    "session_key": session_key,
                    "client_epoch": 1,
                    "generation": 1,
                }));
                tokio::pin!(sub_fut);

                // While reaping reservation is held, subscribe_session must wait instead of racing.
                assert!(
                    tokio::time::timeout(Duration::from_millis(60), &mut sub_fut)
                        .await
                        .is_err(),
                    "subscribe_session must await active reaping reservation"
                );

                let _ = release_tx.send(());
                let reaped = sweep_task.await.expect("sweep task");
                assert_eq!(reaped, 1, "reaper should complete verified shutdown");
                sub_fut.await
            };
            assert_eq!(sub["ok"], json!(true), "subscribe should resolve cleanly: {sub}");
            assert_eq!(
                sub["data"]["daemon_epoch"],
                json!("stopped"),
                "subscribe waking after reap should receive Stopped snapshot: {sub}"
            );

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }
    }

    #[tokio::test]
    async fn auto_reap_does_not_reap_daemon_with_queued_inputs_and_resets_idle_timer() {
        let (tmp, core, handle, session_key) = setup_reap_test_core(
            "0reapque01",
            Duration::from_millis(60),
            Duration::from_secs(60),
        )
        .await;

        handle.controller().set_queued_inputs(vec![pt_wire::PublicQueuedInputV1 {
            queue_item_id: "q-1".to_string(),
            content_preview: "follow-up prompt".to_string(),
            image_count: 0,
            unknown_fields: BTreeMap::new(),
        }]);

        tokio::time::sleep(Duration::from_millis(90)).await;
        let before_busy = core
            .inner
            .reap_activity
            .lock()
            .unwrap()
            .get(&session_key)
            .expect("reap timestamps tracked")
            .last_busy_at;

        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
        assert!(
            !handle.controller().terminated(),
            "nonempty prompt queue must prevent auto-reap"
        );

        let after_busy = core
            .inner
            .reap_activity
            .lock()
            .unwrap()
            .get(&session_key)
            .expect("reap timestamps tracked")
            .last_busy_at;
        assert!(
            after_busy > before_busy,
            "nonempty prompt queue must reset last_busy_at"
        );

        // Clearing the queue immediately after the busy reset must not reap until the idle
        // threshold elapses again.
        handle.controller().set_queued_inputs(Vec::new());
        assert_eq!(
            sweep_idle_local_daemons(&core.inner).await,
            0,
            "daemon should remain within the freshly reset idle window"
        );
        assert!(!handle.controller().terminated());

        tokio::time::sleep(Duration::from_millis(90)).await;
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 1);
        assert!(
            handle.controller().terminated(),
            "daemon should be reaped once queue drains and idle threshold elapses"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn auto_reap_retains_unknown_wire_field_diagnostic_when_sibling_probe_fails() {
        let (tmp, core, handle, session_key) = setup_reap_test_core(
            "0reapsib01",
            Duration::from_millis(40),
            Duration::from_secs(60),
        )
        .await;

        let mut extra = BTreeMap::new();
        extra.insert("future_activity_flag".to_string(), json!(true));
        handle.controller().set_sync_extra_fields(extra);
        handle.controller().fail_next_tui_attachment_reads(1);

        tokio::time::sleep(Duration::from_millis(70)).await;
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
        assert!(
            !handle.controller().terminated(),
            "daemon must not be reaped when /sync has unknown fields and /tui-attachment fails"
        );

        let diag = core
            .idle_reap_diagnostic(&session_key)
            .expect("unknown /sync field diagnostic must be retained even when /tui-attachment fails");
        assert!(
            diag.contains("/sync")
                && diag.contains("unhandled_fields")
                && diag.contains("future_activity_flag")
                && diag.contains("/tui-attachment"),
            "expected detailed /sync unknown field and sibling /tui-attachment failure, got: {diag}"
        );

        let boot = core.rpc(json!({ "type": "get_bootstrap" })).await;
        assert_eq!(boot["ok"], json!(true));
        let entry = boot["data"]["sessions"]
            .as_array()
            .expect("sessions array")
            .iter()
            .find(|s| s["session_key"] == json!(session_key))
            .expect("session should remain in fleet");
        let discreet_error = entry["activity"]["discreet_error"]
            .as_str()
            .expect("discreet_error should surface wire diagnostic");
        assert!(
            discreet_error.contains("future_activity_flag")
                && discreet_error.contains("/tui-attachment"),
            "discreet_error should expose both unknown field path and sibling probe error: {discreet_error}"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn auto_reap_coordinates_with_concurrent_archive_both_orderings() {
        // Case A: archive_session acquires reap block before reaper reserves
        // -> reaper skips without terminating, archive owns shutdown cleanly.
        {
            let (tmp, core, handle, session_key) = setup_reap_test_core(
                "0reaparc01",
                Duration::from_millis(40),
                Duration::from_secs(60),
            )
            .await;

            let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
            let (release_tx, release_rx) = tokio::sync::oneshot::channel();
            let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
            let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
            *core.inner.test_archive_after_presence_probe.lock().unwrap() =
                Some(Arc::new(move |_key| {
                    let entered_tx = Arc::clone(&entered_tx);
                    let release_rx = Arc::clone(&release_rx);
                    Box::pin(async move {
                        if let Some(tx) = entered_tx.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                        let rx = release_rx.lock().await.take();
                        if let Some(rx) = rx {
                            let _ = rx.await;
                        }
                    })
                }));

            tokio::time::sleep(Duration::from_millis(70)).await;
            let archive_res = {
                let archive_fut = core.rpc(json!({
                    "type": "archive_session",
                    "session_key": session_key,
                    "confirmed_active_work": false,
                }));
                tokio::pin!(archive_fut);

                tokio::select! {
                    res = &mut archive_fut => panic!("archive should pause in presence hook: {res}"),
                    _ = entered_rx => {
                        assert_eq!(
                            sweep_idle_local_daemons(&core.inner).await,
                            0,
                            "reaper must skip session blocked by in-flight archive"
                        );
                        assert!(
                            !handle.controller().terminated(),
                            "reaper must not terminate while archive holds reap block"
                        );
                        let _ = release_tx.send(());
                        archive_fut.await
                    }
                }
            };
            assert_eq!(archive_res["ok"], json!(true), "archive should succeed: {archive_res}");
            assert!(
                !core.inner.is_reap_blocked(&session_key),
                "reap block must be released after archive returns"
            );

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }

        // Case B: reaper reserves `reaping_sessions` before archive_session starts
        // -> archive waits for reap resolution and observes Stopped session cleanly.
        {
            let (tmp, core, handle, session_key) = setup_reap_test_core(
                "0reaparc02",
                Duration::from_millis(40),
                Duration::from_secs(60),
            )
            .await;

            let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
            let (release_tx, release_rx) = tokio::sync::oneshot::channel();
            let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
            let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
            *core.inner.test_reap_after_reservation.lock().unwrap() = Some(Arc::new(move |_key| {
                let entered_tx = Arc::clone(&entered_tx);
                let release_rx = Arc::clone(&release_rx);
                Box::pin(async move {
                    if let Some(tx) = entered_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    let rx = release_rx.lock().await.take();
                    if let Some(rx) = rx {
                        let _ = rx.await;
                    }
                })
            }));

            tokio::time::sleep(Duration::from_millis(70)).await;
            let sweep_inner = Arc::clone(&core.inner);
            let sweep_task =
                tokio::spawn(async move { sweep_idle_local_daemons(&sweep_inner).await });

            entered_rx
                .await
                .expect("reaper should reach post-reservation hook");

            let archive_res = {
                let archive_fut = core.rpc(json!({
                    "type": "archive_session",
                    "session_key": session_key,
                    "confirmed_active_work": false,
                }));
                tokio::pin!(archive_fut);

                assert!(
                    tokio::time::timeout(Duration::from_millis(60), &mut archive_fut)
                        .await
                        .is_err(),
                    "archive_session must await active reaping reservation"
                );

                let _ = release_tx.send(());
                let reaped = sweep_task.await.expect("sweep task");
                assert_eq!(reaped, 1, "reaper should complete verified shutdown");
                archive_fut.await
            };

            assert_eq!(archive_res["ok"], json!(true), "archive should succeed: {archive_res}");
            assert_eq!(
                archive_res["data"]["archived"]["stop_outcome"],
                json!("stopped"),
                "archive waking after reap should observe already-stopped daemon: {archive_res}"
            );
            assert!(
                !core.inner.is_reap_blocked(&session_key),
                "reap block must be released after archive returns"
            );

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }
    }

    #[tokio::test]
    async fn auto_reap_coordinates_with_concurrent_resume_both_orderings() {
        // Case A: resume_session acquires reap block before reaper reserves
        // -> reaper skips without terminating, resume returns the live session cleanly.
        {
            let session_id = "0reapres01";
            let tmp = std::env::temp_dir().join(format!(
                "pt-core-auto-reap-{}-{}",
                session_id,
                uuid::Uuid::new_v4().simple()
            ));
            let state_dir = tmp.join("state");
            let data_dir = tmp.join("data");
            let sessions_v1 = data_dir.join("sessions-v1");
            let project_dir = tmp.join("project");
            std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
            std::fs::create_dir_all(&project_dir).expect("project dir");

            let fake_bin = tmp.join("fake-polytoken-ok.sh");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::write(&fake_bin, "#!/bin/sh\nexit 0\n").expect("write fake bin");
                let mut perms = std::fs::metadata(&fake_bin).unwrap().permissions();
                perms.set_mode(0o755);
                std::fs::set_permissions(&fake_bin, perms).unwrap();
            }

            let handle = pt_sim::SimDaemon::start(
                pt_sim::SimConfig::default()
                    .with_session_id(session_id)
                    .with_project_path(project_dir.to_string_lossy())
                    .with_title("Reap resume race test A"),
            )
            .await
            .expect("start sim");
            handle
                .write_session_files(&sessions_v1)
                .expect("write session files");

            let core = Core::with_options(CoreOptions {
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(fake_bin),
                idle_daemon_auto_reap_enabled: true,
                idle_daemon_reap_threshold_override: Some(Duration::from_millis(40)),
                idle_daemon_reap_interval_override: Some(Duration::from_secs(60)),
                ..CoreOptions::default()
            })
            .await
            .expect("start core");

            let discovered = core
                .inner
                .local
                .discover_session_by_id(session_id)
                .await
                .expect("discover local session")
                .expect("sim session should be discoverable");
            core.inner.register_managed_local_daemon(&discovered, 0, None);
            let session_key = format!("local:{session_id}");

            let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
            let (release_tx, release_rx) = tokio::sync::oneshot::channel();
            let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
            let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
            *core.inner.test_resume_after_reap_block.lock().unwrap() =
                Some(Arc::new(move |_key| {
                    let entered_tx = Arc::clone(&entered_tx);
                    let release_rx = Arc::clone(&release_rx);
                    Box::pin(async move {
                        if let Some(tx) = entered_tx.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                        let rx = release_rx.lock().await.take();
                        if let Some(rx) = rx {
                            let _ = rx.await;
                        }
                    })
                }));

            tokio::time::sleep(Duration::from_millis(70)).await;
            let resume_res = {
                let resume_fut = core.rpc(json!({
                    "type": "resume_session",
                    "host_id": "local",
                    "session_id": "0reapres01",
                }));
                tokio::pin!(resume_fut);

                tokio::select! {
                    res = &mut resume_fut => panic!("resume should pause in reap-block hook: {res}"),
                    _ = entered_rx => {
                        assert_eq!(
                            sweep_idle_local_daemons(&core.inner).await,
                            0,
                            "reaper must skip session blocked by in-flight resume"
                        );
                        assert!(
                            !handle.controller().terminated(),
                            "reaper must not terminate while resume holds reap block"
                        );
                        let _ = release_tx.send(());
                        resume_fut.await
                    }
                }
            };
            assert_eq!(resume_res["ok"], json!(true), "resume should succeed: {resume_res}");
            assert_eq!(
                resume_res["data"]["session"]["lifecycle"],
                json!("live"),
                "resumed session should remain live: {resume_res}"
            );
            assert!(!handle.controller().terminated());
            assert!(
                !core.inner.is_reap_blocked(&session_key),
                "reap block must be released after resume returns"
            );

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }

        // Case B: reaper reserves `reaping_sessions` before resume_session starts
        // -> resume awaits reap resolution before discovering/spawning on the stopped session.
        {
            let session_id = "0reapres02";
            let tmp = std::env::temp_dir().join(format!(
                "pt-core-auto-reap-{}-{}",
                session_id,
                uuid::Uuid::new_v4().simple()
            ));
            let state_dir = tmp.join("state");
            let data_dir = tmp.join("data");
            let sessions_v1 = data_dir.join("sessions-v1");
            let project_dir = tmp.join("project");
            std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
            std::fs::create_dir_all(&project_dir).expect("project dir");

            let marker_path = tmp.join("fake-polytoken-called");
            let fake_bin = tmp.join("fake-polytoken.sh");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::write(
                    &fake_bin,
                    format!(
                        "#!/bin/sh\necho called > \"{}\"\nexit 1\n",
                        marker_path.display()
                    ),
                )
                .expect("write fake bin");
                let mut perms = std::fs::metadata(&fake_bin).unwrap().permissions();
                perms.set_mode(0o755);
                std::fs::set_permissions(&fake_bin, perms).unwrap();
            }

            let handle = pt_sim::SimDaemon::start(
                pt_sim::SimConfig::default()
                    .with_session_id(session_id)
                    .with_project_path(project_dir.to_string_lossy())
                    .with_title("Reap resume race test"),
            )
            .await
            .expect("start sim");
            handle
                .write_session_files(&sessions_v1)
                .expect("write session files");

            let core = Core::with_options(CoreOptions {
                state_dir_override: Some(state_dir),
                polytoken_data_dir_override: Some(data_dir),
                polytoken_bin_override: Some(fake_bin),
                idle_daemon_auto_reap_enabled: true,
                idle_daemon_reap_threshold_override: Some(Duration::from_millis(40)),
                idle_daemon_reap_interval_override: Some(Duration::from_secs(60)),
                ..CoreOptions::default()
            })
            .await
            .expect("start core");

            let discovered = core
                .inner
                .local
                .discover_session_by_id(session_id)
                .await
                .expect("discover local session")
                .expect("sim session should be discoverable");
            core.inner.register_managed_local_daemon(&discovered, 0, None);
            let session_key = format!("local:{session_id}");

            let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
            let (release_tx, release_rx) = tokio::sync::oneshot::channel();
            let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
            let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));
            *core.inner.test_reap_after_reservation.lock().unwrap() = Some(Arc::new(move |_key| {
                let entered_tx = Arc::clone(&entered_tx);
                let release_rx = Arc::clone(&release_rx);
                Box::pin(async move {
                    if let Some(tx) = entered_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    let rx = release_rx.lock().await.take();
                    if let Some(rx) = rx {
                        let _ = rx.await;
                    }
                })
            }));

            tokio::time::sleep(Duration::from_millis(70)).await;
            let sweep_inner = Arc::clone(&core.inner);
            let sweep_task =
                tokio::spawn(async move { sweep_idle_local_daemons(&sweep_inner).await });

            entered_rx
                .await
                .expect("reaper should reach post-reservation hook");

            let resume_res = {
                let resume_fut = core.rpc(json!({
                    "type": "resume_session",
                    "host_id": "local",
                    "session_id": session_id,
                }));
                tokio::pin!(resume_fut);

                assert!(
                    tokio::time::timeout(Duration::from_millis(60), &mut resume_fut)
                        .await
                        .is_err(),
                    "resume_session must await active reaping reservation"
                );
                assert!(
                    !marker_path.exists(),
                    "resume must not spawn before reap finishes"
                );

                let _ = release_tx.send(());
                let reaped = sweep_task.await.expect("sweep task");
                assert_eq!(reaped, 1, "reaper should complete verified shutdown");
                resume_fut.await
            };

            // Resume woke after reap completed, observed Stopped state, and invoked the fake
            // binary (instead of racing and returning the dying live daemon).
            assert_eq!(
                resume_res["ok"],
                json!(false),
                "fake binary exits 1 when resuming the post-reap stopped session: {resume_res}"
            );
            assert!(
                marker_path.exists(),
                "resume waking after reap must observe stopped session and attempt fresh spawn"
            );
            assert!(
                !core.inner.is_reap_blocked(&session_key),
                "reap block must be released even when resume returns an error"
            );

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }
    }

    #[tokio::test]
    async fn auto_reap_retains_unknown_wire_diagnostic_when_sibling_probe_times_out() {
        let session_id = "0reaptmo01";
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-auto-reap-{}-{}",
            session_id,
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Reap timeout diagnostic test"),
        )
        .await
        .expect("start sim");
        handle
            .write_session_files(&sessions_v1)
            .expect("write session files");

        let core = Core::with_options(CoreOptions {
            state_dir_override: Some(state_dir),
            polytoken_data_dir_override: Some(data_dir),
            idle_daemon_auto_reap_enabled: true,
            idle_daemon_reap_threshold_override: Some(Duration::from_millis(40)),
            idle_daemon_reap_interval_override: Some(Duration::from_secs(60)),
            idle_daemon_reap_probe_timeout_override: Some(Duration::from_millis(120)),
            ..CoreOptions::default()
        })
        .await
        .expect("start core");

        let discovered = core
            .inner
            .local
            .discover_session_by_id(session_id)
            .await
            .expect("discover local session")
            .expect("sim session should be discoverable");
        core.inner.register_managed_local_daemon(&discovered, 0, None);
        let session_key = format!("local:{session_id}");

        let mut extra = BTreeMap::new();
        extra.insert("future_sync_lock".to_string(), json!("held"));
        handle.controller().set_sync_extra_fields(extra);
        handle.controller().set_tui_attachment_delay_ms(500);

        tokio::time::sleep(Duration::from_millis(70)).await;
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
        assert!(
            !handle.controller().terminated(),
            "timed-out sibling probe and unknown /sync field must refuse shutdown"
        );

        let diag = core
            .idle_reap_diagnostic(&session_key)
            .expect("unknown /sync field must remain inspectable alongside timed-out sibling");
        assert!(
            diag.contains("/sync")
                && diag.contains("unhandled_fields")
                && diag.contains("future_sync_lock")
                && diag.contains("/tui-attachment (timeout)"),
            "expected /sync unknown field and /tui-attachment timeout in diagnostic, got: {diag}"
        );

        let boot = core.rpc(json!({ "type": "get_bootstrap" })).await;
        assert_eq!(boot["ok"], json!(true));
        let entry = boot["data"]["sessions"]
            .as_array()
            .expect("sessions array")
            .iter()
            .find(|s| s["session_key"] == json!(session_key))
            .expect("session should remain in fleet");
        let discreet_error = entry["activity"]["discreet_error"]
            .as_str()
            .expect("discreet_error should surface wire diagnostic and sibling timeout");
        assert!(
            discreet_error.contains("future_sync_lock")
                && discreet_error.contains("/tui-attachment (timeout)"),
            "discreet_error should expose both unknown field and sibling timeout: {discreet_error}"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn auto_reap_resets_idle_timer_on_queued_inputs_even_when_sibling_probe_fails() {
        let (tmp, core, handle, session_key) = setup_reap_test_core(
            "0reapqfail1",
            Duration::from_millis(150),
            Duration::from_secs(60),
        )
        .await;

        handle.controller().set_queued_inputs(vec![pt_wire::PublicQueuedInputV1 {
            queue_item_id: "q-sibling-fail".to_string(),
            content_preview: "queued while sibling fails".to_string(),
            image_count: 0,
            unknown_fields: BTreeMap::new(),
        }]);
        handle.controller().fail_next_tui_attachment_reads(1);

        tokio::time::sleep(Duration::from_millis(180)).await;
        let before_busy = core
            .inner
            .reap_activity
            .lock()
            .unwrap()
            .get(&session_key)
            .expect("reap timestamps tracked")
            .last_busy_at;

        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
        assert!(!handle.controller().terminated());
        let diag = core
            .idle_reap_diagnostic(&session_key)
            .expect("failed sibling probe should still record diagnostic");
        assert!(
            diag.contains("/tui-attachment"),
            "expected /tui-attachment failure in diagnostic, got: {diag}"
        );

        let after_busy = core
            .inner
            .reap_activity
            .lock()
            .unwrap()
            .get(&session_key)
            .expect("reap timestamps tracked")
            .last_busy_at;
        assert!(
            after_busy > before_busy,
            "queued prompt observed on /sync must reset last_busy_at even when a sibling probe fails"
        );

        // Drain the queue and retry before the freshly reset idle threshold elapses:
        // daemon must NOT be reaped early.
        handle.controller().set_queued_inputs(Vec::new());
        assert_eq!(
            sweep_idle_local_daemons(&core.inner).await,
            0,
            "daemon must not be reaped before the reset idle window elapses"
        );
        assert!(!handle.controller().terminated());

        // Once the idle threshold elapses cleanly, the daemon can be reaped.
        tokio::time::sleep(Duration::from_millis(180)).await;
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 1);
        assert!(handle.controller().terminated());

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn auto_reap_clears_transient_probe_error_on_clean_verification_without_clearing_unrelated_error() {
        // Case 1: transient probe error clears on clean verification when TUI is attached.
        {
            let (tmp, core, handle, session_key) = setup_reap_test_core(
                "0reapclr01",
                Duration::from_millis(40),
                Duration::from_secs(60),
            )
            .await;

            handle.controller().fail_next_tui_attachment_reads(1);
            tokio::time::sleep(Duration::from_millis(70)).await;
            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
            assert!(
                core.idle_reap_diagnostic(&session_key)
                    .is_some_and(|d| d.contains("/tui-attachment")),
                "transient probe error should be cached"
            );

            handle
                .controller()
                .set_tui_attachment(Some(pt_wire::TuiAttachmentSnapshot {
                    active_pid: 4242,
                    active_process_start_token: Some(99),
                    active_terminal_label: Some("ttys001".to_string()),
                    expires_at: "2099-01-01T00:00:00Z".to_string(),
                    last_seen_at: "2026-12-25T00:00:00Z".to_string(),
                    unknown_fields: BTreeMap::new(),
                }));

            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
            assert!(!handle.controller().terminated());
            assert_eq!(
                core.idle_reap_diagnostic(&session_key),
                None,
                "clean verification should clear resolved transient probe diagnostic"
            );

            let boot = core.rpc(json!({ "type": "get_bootstrap" })).await;
            assert_eq!(boot["ok"], json!(true));
            let entry = boot["data"]["sessions"]
                .as_array()
                .expect("sessions array")
                .iter()
                .find(|s| s["session_key"] == json!(session_key))
                .expect("session present");
            assert_eq!(
                entry["activity"]["discreet_error"],
                json!(null),
                "matching transient discreet_error should be cleared after clean verification"
            );

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }

        // Case 2: clean verification with queued prompt clears cached probe diagnostic
        // without clobbering an unrelated discreet_error.
        {
            let (tmp, core, handle, session_key) = setup_reap_test_core(
                "0reapclr02",
                Duration::from_millis(40),
                Duration::from_secs(60),
            )
            .await;

            handle.controller().fail_next_tui_attachment_reads(1);
            tokio::time::sleep(Duration::from_millis(70)).await;
            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
            assert!(core.idle_reap_diagnostic(&session_key).is_some());

            {
                let mut fleet = core.inner.fleet.lock().await;
                let rt = fleet.sessions.get_mut(&session_key).expect("session");
                rt.summary.activity.discreet_error = Some("unrelated operator error".to_string());
            }

            handle.controller().set_queued_inputs(vec![pt_wire::PublicQueuedInputV1 {
                queue_item_id: "q-clean".to_string(),
                content_preview: "queued".to_string(),
                image_count: 0,
                unknown_fields: BTreeMap::new(),
            }]);

            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
            assert!(!handle.controller().terminated());
            assert_eq!(
                core.idle_reap_diagnostic(&session_key),
                None,
                "clean verification should retire transient probe cache entry"
            );
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get(&session_key).expect("session");
            assert_eq!(
                rt.summary.activity.discreet_error.as_deref(),
                Some("unrelated operator error"),
                "clean verification must not clear an unrelated discreet_error"
            );
            drop(fleet);

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }
    }

    #[tokio::test]
    async fn auto_reap_stale_probe_after_daemon_replacement_does_not_seed_replacement_diagnostic() {
        let session_id = "0reaprep01";
        let tmp = std::env::temp_dir().join(format!(
            "pt-core-auto-reap-{}-{}",
            session_id,
            uuid::Uuid::new_v4().simple()
        ));
        let state_dir = tmp.join("state");
        let data_dir = tmp.join("data");
        let sessions_v1 = data_dir.join("sessions-v1");
        let project_dir = tmp.join("project");
        std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
        std::fs::create_dir_all(&project_dir).expect("project dir");

        let handle1 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Old daemon"),
        )
        .await
        .expect("start sim 1");
        handle1
            .write_session_files(&sessions_v1)
            .expect("write session files 1");

        let core = Core::with_options(CoreOptions {
            state_dir_override: Some(state_dir),
            polytoken_data_dir_override: Some(data_dir),
            idle_daemon_auto_reap_enabled: true,
            idle_daemon_reap_threshold_override: Some(Duration::from_millis(40)),
            idle_daemon_reap_interval_override: Some(Duration::from_secs(60)),
            ..CoreOptions::default()
        })
        .await
        .expect("start core");

        let discovered1 = core
            .inner
            .local
            .discover_session_by_id(session_id)
            .await
            .expect("discover local session 1")
            .expect("sim session 1 should be discoverable");
        core.inner.register_managed_local_daemon(&discovered1, 0, None);
        let session_key = format!("local:{session_id}");

        // Delay and fail /tui-attachment on the old daemon so the sweep is in-flight when
        // the replacement daemon takes over.
        handle1.controller().set_tui_attachment_delay_ms(300);
        handle1.controller().fail_next_tui_attachment_reads(1);

        tokio::time::sleep(Duration::from_millis(70)).await;
        let sweep_inner = Arc::clone(&core.inner);
        let sweep_task = tokio::spawn(async move { sweep_idle_local_daemons(&sweep_inner).await });

        tokio::time::sleep(Duration::from_millis(60)).await;

        // Replace with a new daemon for the same session_id (new port / daemon_signature / token).
        let handle2 = pt_sim::SimDaemon::start(
            pt_sim::SimConfig::default()
                .with_session_id(session_id)
                .with_project_path(project_dir.to_string_lossy())
                .with_title("Replacement daemon"),
        )
        .await
        .expect("start sim 2");
        handle2
            .write_session_files(&sessions_v1)
            .expect("write session files 2");
        refresh_local_fleet(&core.inner, false)
            .await
            .expect("refresh replacement daemon");
        let discovered2 = core
            .inner
            .local
            .discover_session_by_id(session_id)
            .await
            .expect("discover local session 2")
            .expect("sim session 2 should be discoverable");
        core.inner.register_managed_local_daemon(&discovered2, 0, None);

        // Wait for the stale probe against handle1 to complete.
        assert_eq!(sweep_task.await.expect("sweep task"), 0);
        assert_eq!(
            core.idle_reap_diagnostic(&session_key),
            None,
            "stale probe from replaced daemon must not populate reap_diagnostics"
        );

        // Run another fleet refresh + poll cycle to ensure no cached diagnostic leaks onto
        // the replacement daemon.
        refresh_local_fleet(&core.inner, false)
            .await
            .expect("post-replacement refresh");
        let boot = core.rpc(json!({ "type": "get_bootstrap" })).await;
        assert_eq!(boot["ok"], json!(true));
        let entry = boot["data"]["sessions"]
            .as_array()
            .expect("sessions array")
            .iter()
            .find(|s| s["session_key"] == json!(session_key))
            .expect("replacement session present");
        assert_eq!(
            entry["activity"]["discreet_error"],
            json!(null),
            "replacement daemon must not inherit stale probe diagnostic: {entry}"
        );

        drop(core);
        handle1.shutdown().await;
        handle2.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn auto_reap_preserves_unconfirmed_shutdown_warning_across_clean_verification() {
        let (tmp, core, handle, session_key) = setup_reap_test_core(
            "0reapkeepw1",
            Duration::from_millis(40),
            Duration::from_secs(60),
        )
        .await;

        handle
            .controller()
            .set_terminate_behavior(pt_sim::SimTerminateBehavior::Ignore);

        tokio::time::sleep(Duration::from_millis(70)).await;
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
        assert!(
            core.idle_reap_diagnostic(&session_key)
                .is_some_and(|d| d.contains("idle auto-reap failed")),
            "unconfirmed shutdown failure should be recorded"
        );

        // Intervening sweep with an unknown wire field on /tui-attachment must surface BOTH the
        // existing unconfirmed-shutdown warning AND the new wire probe diagnostic.
        let mut events = core.subscribe();
        let mut extra = BTreeMap::new();
        extra.insert("future_lease_mode".to_string(), json!("shared"));
        handle.controller().set_tui_attachment_extra_fields(extra);
        tokio::time::sleep(Duration::from_millis(70)).await;
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);

        let saw_probe_update = tokio::time::timeout(Duration::from_millis(200), async {
            while let Ok(ev) = events.recv().await {
                if ev["type"] == json!("sessions_updated") {
                    return true;
                }
            }
            false
        })
        .await
        .unwrap_or(false);
        assert!(
            saw_probe_update,
            "new probe diagnostic alongside unconfirmed shutdown must emit sessions_updated"
        );

        let combined_cached = core
            .idle_reap_diagnostic(&session_key)
            .expect("combined diagnostic should be cached");
        assert!(
            combined_cached.contains("idle auto-reap failed")
                && combined_cached.contains("future_lease_mode"),
            "cached diagnostic must retain unconfirmed shutdown warning AND expose unknown field: {combined_cached}"
        );
        let boot_during_probe = core.rpc(json!({ "type": "get_bootstrap" })).await;
        assert_eq!(boot_during_probe["ok"], json!(true));
        let entry_during_probe = boot_during_probe["data"]["sessions"]
            .as_array()
            .expect("sessions array")
            .iter()
            .find(|s| s["session_key"] == json!(session_key))
            .expect("session present");
        let discreet_during_probe = entry_during_probe["activity"]["discreet_error"]
            .as_str()
            .expect("discreet_error present during probe failure");
        assert!(
            discreet_during_probe.contains("idle auto-reap failed")
                && discreet_during_probe.contains("future_lease_mode"),
            "bootstrap discreet_error must expose both unconfirmed shutdown warning and unknown field: {discreet_during_probe}"
        );
        assert!(
            entry_during_probe["archive_risk"]["at_risk_items"]
                .as_array()
                .is_some_and(|items| items
                    .iter()
                    .any(|item| item.as_str().is_some_and(|s| s.contains("shutdown unconfirmed")))),
            "archive_risk must retain shutdown unconfirmed warning during probe failure: {entry_during_probe}"
        );

        // Clear the unknown field and attach a TUI so the next sweep runs a clean all-probe
        // verification without retrying /terminate, then wait past the idle threshold.
        handle
            .controller()
            .set_tui_attachment_extra_fields(BTreeMap::new());
        handle
            .controller()
            .set_tui_attachment(Some(pt_wire::TuiAttachmentSnapshot {
                active_pid: 4242,
                active_process_start_token: Some(99),
                active_terminal_label: Some("ttys002".to_string()),
                expires_at: "2099-01-01T00:00:00Z".to_string(),
                last_seen_at: "2026-12-25T00:00:00Z".to_string(),
                unknown_fields: BTreeMap::new(),
            }));
        tokio::time::sleep(Duration::from_millis(70)).await;
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);

        let recovered_cached = core
            .idle_reap_diagnostic(&session_key)
            .expect("unconfirmed shutdown warning should remain cached");
        assert!(
            recovered_cached.contains("idle auto-reap failed")
                && !recovered_cached.contains("future_lease_mode"),
            "clean verification probe must clear probe diagnostic while keeping unconfirmed shutdown warning: {recovered_cached}"
        );
        let boot = core.rpc(json!({ "type": "get_bootstrap" })).await;
        assert_eq!(boot["ok"], json!(true));
        let entry = boot["data"]["sessions"]
            .as_array()
            .expect("sessions array")
            .iter()
            .find(|s| s["session_key"] == json!(session_key))
            .expect("session present");
        let discreet_after_recovery = entry["activity"]["discreet_error"]
            .as_str()
            .expect("discreet_error must remain set after clean verification");
        assert!(
            discreet_after_recovery.contains("idle auto-reap failed")
                && !discreet_after_recovery.contains("future_lease_mode"),
            "discreet_error must revert to only the unconfirmed shutdown warning: {discreet_after_recovery}"
        );
        assert!(
            entry["archive_risk"]["at_risk_items"]
                .as_array()
                .is_some_and(|items| items
                    .iter()
                    .any(|item| item.as_str().is_some_and(|s| s.contains("shutdown unconfirmed")))),
            "archive_risk must retain shutdown unconfirmed warning: {entry}"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn auto_reap_composes_unrelated_error_with_shutdown_warning_and_probe_diagnostic() {
        // Part 1: Unconfirmed shutdown -> intervening unrelated poll error -> /tui-attachment
        // unknown field (`future_lease_mode`) -> clean verification retires ONLY the probe
        // diagnostic while keeping both the unrelated error and the unconfirmed shutdown warning.
        {
            let (tmp, core, handle, session_key) = setup_reap_test_core(
                "0reapcomp1",
                Duration::from_millis(40),
                Duration::from_secs(60),
            )
            .await;

            handle
                .controller()
                .set_terminate_behavior(pt_sim::SimTerminateBehavior::Ignore);

            tokio::time::sleep(Duration::from_millis(70)).await;
            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);
            assert!(
                core.idle_reap_diagnostic(&session_key)
                    .is_some_and(|d| d.contains("idle auto-reap failed")),
                "unconfirmed shutdown failure should be recorded"
            );

            // Trigger an intervening unrelated poll error via a failed turn + fleet refresh poll.
            handle
                .controller()
                .run_scripted_turn(pt_sim::ScriptedTurn::new().with_outcome("failed"));
            refresh_local_fleet(&core.inner, true)
                .await
                .expect("refresh after failed turn");

            let boot_after_poll = core.rpc(json!({ "type": "get_bootstrap" })).await;
            assert_eq!(boot_after_poll["ok"], json!(true));
            let discreet_after_poll = boot_after_poll["data"]["sessions"]
                .as_array()
                .expect("sessions array")
                .iter()
                .find(|s| s["session_key"] == json!(session_key))
                .expect("session present")["activity"]["discreet_error"]
                .as_str()
                .expect("discreet_error present after poll");
            assert!(
                discreet_after_poll.contains("Turn failed")
                    && discreet_after_poll.contains("idle auto-reap failed"),
                "poll must compose unrelated error and unconfirmed shutdown warning: {discreet_after_poll}"
            );

            // Now introduce an unknown wire field on /tui-attachment and run a sweep.
            let mut events = core.subscribe();
            let mut extra = BTreeMap::new();
            extra.insert("future_lease_mode".to_string(), json!("shared"));
            handle.controller().set_tui_attachment_extra_fields(extra);
            tokio::time::sleep(Duration::from_millis(70)).await;
            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);

            let event_discreet = tokio::time::timeout(Duration::from_millis(200), async {
                while let Ok(ev) = events.recv().await {
                    if ev["type"] == json!("sessions_updated") {
                        if let Some(err) = ev["sessions"]
                            .as_array()
                            .and_then(|arr| {
                                arr.iter().find(|s| s["session_key"] == json!(session_key))
                            })
                            .and_then(|s| s["activity"]["discreet_error"].as_str())
                        {
                            return Some(err.to_string());
                        }
                    }
                }
                None
            })
            .await
            .ok()
            .flatten()
            .expect("probe diagnostic alongside unrelated error must emit sessions_updated");
            assert!(
                event_discreet.contains("Turn failed")
                    && event_discreet.contains("idle auto-reap failed")
                    && event_discreet.contains("future_lease_mode"),
                "sessions_updated payload must compose unrelated error, shutdown warning, and probe diagnostic: {event_discreet}"
            );

            let boot_during_probe = core.rpc(json!({ "type": "get_bootstrap" })).await;
            assert_eq!(boot_during_probe["ok"], json!(true));
            let discreet_during_probe = boot_during_probe["data"]["sessions"]
                .as_array()
                .expect("sessions array")
                .iter()
                .find(|s| s["session_key"] == json!(session_key))
                .expect("session present")["activity"]["discreet_error"]
                .as_str()
                .expect("discreet_error present during probe failure");
            assert!(
                discreet_during_probe.contains("Turn failed")
                    && discreet_during_probe.contains("idle auto-reap failed")
                    && discreet_during_probe.contains("future_lease_mode"),
                "bootstrap discreet_error must compose unrelated error, shutdown warning, and probe diagnostic: {discreet_during_probe}"
            );

            // Re-running a fleet refresh poll must keep the exact same composition without
            // duplicating or dropping any part.
            refresh_local_fleet(&core.inner, true)
                .await
                .expect("refresh during active probe diagnostic");
            let boot_after_repoll = core.rpc(json!({ "type": "get_bootstrap" })).await;
            let discreet_after_repoll = boot_after_repoll["data"]["sessions"]
                .as_array()
                .expect("sessions array")
                .iter()
                .find(|s| s["session_key"] == json!(session_key))
                .expect("session present")["activity"]["discreet_error"]
                .as_str()
                .expect("discreet_error present after re-poll");
            assert_eq!(
                discreet_after_repoll, discreet_during_probe,
                "re-poll must preserve exact composed discreet_error without duplication"
            );

            // Clear the unknown field and attach a TUI so clean verification retires ONLY the
            // probe diagnostic.
            handle
                .controller()
                .set_tui_attachment_extra_fields(BTreeMap::new());
            handle
                .controller()
                .set_tui_attachment(Some(pt_wire::TuiAttachmentSnapshot {
                    active_pid: 4242,
                    active_process_start_token: Some(99),
                    active_terminal_label: Some("ttys003".to_string()),
                    expires_at: "2099-01-01T00:00:00Z".to_string(),
                    last_seen_at: "2026-12-25T00:00:00Z".to_string(),
                    unknown_fields: BTreeMap::new(),
                }));
            tokio::time::sleep(Duration::from_millis(70)).await;
            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);

            let boot_after_clear = core.rpc(json!({ "type": "get_bootstrap" })).await;
            assert_eq!(boot_after_clear["ok"], json!(true));
            let discreet_after_clear = boot_after_clear["data"]["sessions"]
                .as_array()
                .expect("sessions array")
                .iter()
                .find(|s| s["session_key"] == json!(session_key))
                .expect("session present")["activity"]["discreet_error"]
                .as_str()
                .expect("discreet_error must remain set after clean verification");
            assert!(
                discreet_after_clear.contains("Turn failed")
                    && discreet_after_clear.contains("idle auto-reap failed")
                    && !discreet_after_clear.contains("future_lease_mode"),
                "clean verification must remove ONLY probe diagnostic while keeping unrelated error and shutdown warning: {discreet_after_clear}"
            );

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }

        // Part 2: First-time probe failure with an existing unrelated error surfaces immediately
        // in both sessions_updated and get_bootstrap.
        {
            let (tmp, core, handle, session_key) = setup_reap_test_core(
                "0reapcomp2",
                Duration::from_millis(40),
                Duration::from_secs(60),
            )
            .await;

            handle
                .controller()
                .run_scripted_turn(pt_sim::ScriptedTurn::new().with_outcome("failed"));
            refresh_local_fleet(&core.inner, true)
                .await
                .expect("refresh after failed turn");

            let mut events = core.subscribe();
            let mut extra = BTreeMap::new();
            extra.insert("future_lease_mode".to_string(), json!("exclusive"));
            handle.controller().set_tui_attachment_extra_fields(extra);
            tokio::time::sleep(Duration::from_millis(70)).await;
            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);

            let event_discreet = tokio::time::timeout(Duration::from_millis(200), async {
                while let Ok(ev) = events.recv().await {
                    if ev["type"] == json!("sessions_updated") {
                        if let Some(err) = ev["sessions"]
                            .as_array()
                            .and_then(|arr| {
                                arr.iter().find(|s| s["session_key"] == json!(session_key))
                            })
                            .and_then(|s| s["activity"]["discreet_error"].as_str())
                        {
                            return Some(err.to_string());
                        }
                    }
                }
                None
            })
            .await
            .ok()
            .flatten()
            .expect("first-time probe failure with existing unrelated error must emit sessions_updated");
            assert!(
                event_discreet.contains("Turn failed")
                    && event_discreet.contains("future_lease_mode"),
                "sessions_updated must expose both existing unrelated error and first-time probe diagnostic: {event_discreet}"
            );

            let boot = core.rpc(json!({ "type": "get_bootstrap" })).await;
            assert_eq!(boot["ok"], json!(true));
            let discreet_error = boot["data"]["sessions"]
                .as_array()
                .expect("sessions array")
                .iter()
                .find(|s| s["session_key"] == json!(session_key))
                .expect("session present")["activity"]["discreet_error"]
                .as_str()
                .expect("discreet_error present");
            assert!(
                discreet_error.contains("Turn failed")
                    && discreet_error.contains("future_lease_mode"),
                "bootstrap must expose both existing unrelated error and first-time probe diagnostic: {discreet_error}"
            );

            // Clean verification removes ONLY the probe diagnostic while leaving the unrelated error.
            handle
                .controller()
                .set_tui_attachment_extra_fields(BTreeMap::new());
            handle
                .controller()
                .set_tui_attachment(Some(pt_wire::TuiAttachmentSnapshot {
                    active_pid: 4242,
                    active_process_start_token: Some(99),
                    active_terminal_label: Some("ttys004".to_string()),
                    expires_at: "2099-01-01T00:00:00Z".to_string(),
                    last_seen_at: "2026-12-25T00:00:00Z".to_string(),
                    unknown_fields: BTreeMap::new(),
                }));
            tokio::time::sleep(Duration::from_millis(70)).await;
            assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);

            let boot_after_clear = core.rpc(json!({ "type": "get_bootstrap" })).await;
            let discreet_after_clear = boot_after_clear["data"]["sessions"]
                .as_array()
                .expect("sessions array")
                .iter()
                .find(|s| s["session_key"] == json!(session_key))
                .expect("session present")["activity"]["discreet_error"]
                .as_str()
                .expect("unrelated error must remain after clean verification");
            assert!(
                discreet_after_clear.contains("Turn failed")
                    && !discreet_after_clear.contains("future_lease_mode"),
                "clean verification must remove ONLY probe diagnostic while keeping unrelated error: {discreet_after_clear}"
            );

            drop(core);
            handle.shutdown().await;
            let _ = std::fs::remove_dir_all(&tmp);
        }
    }

    #[tokio::test]
    async fn auto_reap_preserves_composed_probe_diagnostic_across_subscribe_refresh_and_live_events()
    {
        let (tmp, core, handle, session_key) = setup_reap_test_core(
            "0reapsubc1",
            Duration::from_millis(40),
            Duration::from_secs(60),
        )
        .await;

        // Seed an unrelated error on the daemon via a failed turn and background poll.
        handle
            .controller()
            .run_scripted_turn(pt_sim::ScriptedTurn::new().with_outcome("failed"));
        refresh_local_fleet(&core.inner, true)
            .await
            .expect("refresh after failed turn");

        // Trigger a failed pre-reap probe (unknown wire field on /tui-attachment).
        let mut extra = BTreeMap::new();
        extra.insert("future_lease_mode".to_string(), json!("exclusive"));
        handle.controller().set_tui_attachment_extra_fields(extra);
        tokio::time::sleep(Duration::from_millis(70)).await;
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);

        let assert_composed_once = |discreet: &str, context: &str| {
            assert_eq!(
                discreet.matches("Turn failed").count(),
                1,
                "{context}: unrelated error must appear exactly once: {discreet}"
            );
            assert_eq!(
                discreet.matches("future_lease_mode").count(),
                1,
                "{context}: probe diagnostic must appear exactly once: {discreet}"
            );
            assert_eq!(
                discreet.matches("idle auto-reap skipped").count(),
                1,
                "{context}: reaper prefix must appear exactly once: {discreet}"
            );
        };

        let fetch_bootstrap_discreet = || async {
            let boot = core.rpc(json!({ "type": "get_bootstrap" })).await;
            assert_eq!(boot["ok"], json!(true));
            boot["data"]["sessions"]
                .as_array()
                .expect("sessions array")
                .iter()
                .find(|s| s["session_key"] == json!(session_key))
                .expect("session present")["activity"]["discreet_error"]
                .as_str()
                .map(str::to_string)
        };

        // 1. Subscribe to the session (baseline) -> bootstrap must contain both messages once,
        // and acknowledged_error must remain free of the reaper diagnostic.
        let sub = core
            .rpc(json!({
                "type": "subscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(sub["ok"], json!(true), "subscribe failed: {sub}");

        let discreet_after_subscribe = fetch_bootstrap_discreet()
            .await
            .expect("discreet_error present after subscribe");
        assert_composed_once(&discreet_after_subscribe, "after subscribe baseline");
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get(&session_key).expect("session");
            assert!(
                rt.acknowledged_error
                    .as_deref()
                    .is_none_or(|err| !err.contains("future_lease_mode")),
                "acknowledged_error must stay separate from reaper diagnostic: {:?}",
                rt.acknowledged_error
            );
        }

        // 2. Local fleet refresh while subscribed -> both messages remain once without flicker.
        refresh_local_fleet(&core.inner, true)
            .await
            .expect("refresh while subscribed");
        let discreet_after_refresh = fetch_bootstrap_discreet()
            .await
            .expect("discreet_error present after refresh");
        assert_composed_once(&discreet_after_refresh, "after local fleet refresh");
        assert_eq!(
            discreet_after_refresh, discreet_after_subscribe,
            "local refresh must not alter or duplicate composed discreet_error"
        );

        // 3. Emit a live daemon event on the subscribed session -> both messages remain once
        // in both sessions_updated and get_bootstrap.
        let mut events = core.subscribe();
        handle.controller().emit_daemon_event(
            pt_wire::DaemonEvent::SessionTitleChanged(pt_wire::SessionTitleChangedDaemonEvent {
                fallback_reason: None,
                source: "user".to_string(),
                subagent_handle: None,
                title: "Updated live title".to_string(),
                title_applied: Some(true),
                unknown_fields: BTreeMap::new(),
            }),
        );

        let event_discreet = tokio::time::timeout(Duration::from_secs(2), async {
            while let Ok(ev) = events.recv().await {
                if ev["type"] == json!("sessions_updated") {
                    if let Some(session) = ev["sessions"]
                        .as_array()
                        .and_then(|arr| arr.iter().find(|s| s["session_key"] == json!(session_key)))
                    {
                        if session["title"] == json!("Updated live title") {
                            return session["activity"]["discreet_error"]
                                .as_str()
                                .map(str::to_string);
                        }
                    }
                }
            }
            None
        })
        .await
        .ok()
        .flatten()
        .expect("live daemon event must emit sessions_updated with updated title");
        assert_composed_once(&event_discreet, "sessions_updated after live event");
        assert_eq!(
            event_discreet, discreet_after_subscribe,
            "sessions_updated after live event must preserve exact composed discreet_error"
        );

        let discreet_after_live = fetch_bootstrap_discreet()
            .await
            .expect("discreet_error present after live event");
        assert_composed_once(&discreet_after_live, "bootstrap after live event");
        assert_eq!(
            discreet_after_live, discreet_after_subscribe,
            "bootstrap after live event must preserve exact composed discreet_error"
        );

        // 4. Unsubscribe and run a clean verification sweep -> only the probe diagnostic is
        // removed while the unrelated error remains.
        let unsub = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(unsub["ok"], json!(true), "unsubscribe failed: {unsub}");

        handle
            .controller()
            .set_tui_attachment_extra_fields(BTreeMap::new());
        handle
            .controller()
            .set_tui_attachment(Some(pt_wire::TuiAttachmentSnapshot {
                active_pid: 4242,
                active_process_start_token: Some(99),
                active_terminal_label: Some("ttys005".to_string()),
                expires_at: "2099-01-01T00:00:00Z".to_string(),
                last_seen_at: "2026-12-25T00:00:00Z".to_string(),
                unknown_fields: BTreeMap::new(),
            }));
        tokio::time::sleep(Duration::from_millis(70)).await;
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);

        let discreet_after_clean = fetch_bootstrap_discreet()
            .await
            .expect("unrelated error must remain after clean verification");
        assert_eq!(
            discreet_after_clean.matches("Turn failed").count(),
            1,
            "unrelated error must remain once after clean verification: {discreet_after_clean}"
        );
        assert!(
            !discreet_after_clean.contains("future_lease_mode")
                && !discreet_after_clean.contains("idle auto-reap skipped"),
            "clean verification must remove probe diagnostic: {discreet_after_clean}"
        );

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn auto_reap_clear_notifications_during_subscribe_startup_keeps_error_read() {
        let (tmp, core, handle, session_key) = setup_reap_test_core(
            "0reapack01",
            Duration::from_millis(40),
            Duration::from_secs(60),
        )
        .await;
        let core = Arc::new(core);

        // Seed an unread turn failure via a background fleet refresh so the background
        // activity tracker holds the unread error.
        handle
            .controller()
            .run_scripted_turn(pt_sim::ScriptedTurn::new().with_outcome("failed"));
        refresh_local_fleet(&core.inner, true)
            .await
            .expect("refresh after failed turn");

        // Trigger a failed pre-reap probe so the session summary composes the reaper
        // warning alongside the unread turn failure.
        let mut extra = BTreeMap::new();
        extra.insert("future_lease_mode".to_string(), json!("exclusive"));
        handle.controller().set_tui_attachment_extra_fields(extra);
        tokio::time::sleep(Duration::from_millis(70)).await;
        assert_eq!(sweep_idle_local_daemons(&core.inner).await, 0);

        // Verify precondition: unread error is set and discreet_error is composed.
        {
            let boot = core.rpc(json!({ "type": "get_bootstrap" })).await;
            assert_eq!(boot["ok"], json!(true));
            let session = boot["data"]["sessions"]
                .as_array()
                .expect("sessions array")
                .iter()
                .find(|s| s["session_key"] == json!(session_key))
                .expect("session present");
            assert_eq!(session["activity"]["unread_error"], json!(true));
            let discreet = session["activity"]["discreet_error"]
                .as_str()
                .expect("composed discreet_error before subscribe");
            assert!(discreet.contains("Turn failed"), "missing turn error: {discreet}");
            assert!(
                discreet.contains("future_lease_mode"),
                "missing probe diagnostic: {discreet}"
            );
        }

        // Pause subscribe startup right after baseline so we can clear notifications
        // before startup reconciliation runs.
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<u64>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_tx = Arc::new(StdMutex::new(Some(entered_tx)));
        let release_rx = Arc::new(AsyncMutex::new(Some(release_rx)));

        *core
            .inner
            .test_subscribe_after_baseline
            .lock()
            .expect("hook lock") = Some(Arc::new(move |_key: &str, gen: u64| {
            let entered_tx = Arc::clone(&entered_tx);
            let release_rx = Arc::clone(&release_rx);
            Box::pin(async move {
                if let Some(tx) = entered_tx.lock().expect("entered lock").take() {
                    let _ = tx.send(gen);
                }
                if let Some(rx) = release_rx.lock().await.take() {
                    let _ = rx.await;
                }
            })
        }));

        let core_for_sub = Arc::clone(&core);
        let session_key_for_sub = session_key.clone();
        let sub_task = tokio::spawn(async move {
            core_for_sub
                .rpc(json!({
                    "type": "subscribe_session",
                    "session_key": session_key_for_sub,
                    "client_epoch": 1,
                    "generation": 1,
                }))
                .await
        });

        let started_gen = tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("timed out waiting for subscribe startup hook")
            .expect("hook sender dropped");
        assert!(started_gen >= 1);

        // Clear notifications while startup is paused after baseline.
        let clear_res = core
            .rpc(json!({
                "type": "clear_session_notifications",
                "session_key": session_key,
            }))
            .await;
        assert_eq!(clear_res["ok"], json!(true), "clear notifications failed: {clear_res}");

        // acknowledged_error must store only the underlying turn error, not the reaper warning.
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get(&session_key).expect("session");
            let ack = rt
                .acknowledged_error
                .as_deref()
                .expect("acknowledged_error recorded on clear");
            assert!(ack.contains("Turn failed"), "unexpected ack error: {ack}");
            assert!(
                !ack.contains("future_lease_mode") && !ack.contains("idle auto-reap skipped"),
                "acknowledged_error must exclude reaper diagnostic: {ack}"
            );
        }

        // Resume subscription startup and verify the error stays read while the composed
        // reaper warning remains visible once in discreet_error.
        let _ = release_tx.send(());
        let sub_res = tokio::time::timeout(Duration::from_secs(5), sub_task)
            .await
            .expect("timed out waiting for subscribe task")
            .expect("subscribe task join");
        assert_eq!(sub_res["ok"], json!(true), "subscribe failed: {sub_res}");

        let boot_after = core.rpc(json!({ "type": "get_bootstrap" })).await;
        assert_eq!(boot_after["ok"], json!(true));
        let session_after = boot_after["data"]["sessions"]
            .as_array()
            .expect("sessions array")
            .iter()
            .find(|s| s["session_key"] == json!(session_key))
            .expect("session present");
        assert_eq!(
            session_after["activity"]["unread_error"],
            json!(false),
            "acknowledged error must remain read after subscribe startup completes"
        );
        let discreet_after = session_after["activity"]["discreet_error"]
            .as_str()
            .expect("composed discreet_error must remain visible");
        assert_eq!(
            discreet_after.matches("Turn failed").count(),
            1,
            "turn error must appear once: {discreet_after}"
        );
        assert_eq!(
            discreet_after.matches("future_lease_mode").count(),
            1,
            "probe diagnostic must appear once: {discreet_after}"
        );
        assert_eq!(
            discreet_after.matches("idle auto-reap skipped").count(),
            1,
            "reaper prefix must appear once: {discreet_after}"
        );

        let unsub = core
            .rpc(json!({
                "type": "unsubscribe_session",
                "session_key": session_key,
                "client_epoch": 1,
                "generation": 1,
            }))
            .await;
        assert_eq!(unsub["ok"], json!(true), "unsubscribe failed: {unsub}");

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn set_session_unread_without_prior_bg_tracker_survives_background_polls() {
        let (tmp, core, handle, session_key) = setup_reap_test_core_with_opts(
            "0unread01",
            Duration::from_secs(600),
            Duration::from_secs(600),
            false,
            false,
        )
        .await;

        // Ensure no bg_tracker exists yet before marking unread.
        {
            let mut fleet = core.inner.fleet.lock().await;
            fleet.bg_trackers.remove(&session_key);
        }

        let res = core
            .rpc(json!({
                "type": "set_session_unread",
                "session_key": session_key,
                "unread": true,
            }))
            .await;
        assert_eq!(res["ok"], json!(true), "set_session_unread failed: {res}");

        // First poll seeds the baseline; second poll runs incrementally. Both must preserve unread.
        refresh_local_fleet(&core.inner, false)
            .await
            .expect("first refresh_local_fleet");
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get(&session_key).expect("session runtime");
            assert!(
                rt.summary.activity.unread_completion,
                "unread_completion must survive initial background poll after SetSessionUnread"
            );
            assert!(
                fleet
                    .bg_trackers
                    .get(&session_key)
                    .is_some_and(|t| t.activity.unread_completion()),
                "bg_tracker must retain unread_completion after initial poll"
            );
        }

        refresh_local_fleet(&core.inner, false)
            .await
            .expect("second refresh_local_fleet");
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get(&session_key).expect("session runtime");
            assert!(
                rt.summary.activity.unread_completion,
                "unread_completion must survive subsequent background polls"
            );
        }

        // Explicitly marking read clears it and stays cleared across polls.
        let clear_res = core
            .rpc(json!({
                "type": "set_session_unread",
                "session_key": session_key,
                "unread": false,
            }))
            .await;
        assert_eq!(clear_res["ok"], json!(true));
        refresh_local_fleet(&core.inner, false)
            .await
            .expect("third refresh_local_fleet");
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get(&session_key).expect("session runtime");
            assert!(!rt.summary.activity.unread_completion);
        }

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn set_session_unread_not_clobbered_by_stale_inflight_background_poll() {
        let (tmp, core, handle, session_key) = setup_reap_test_core_with_opts(
            "0unread02",
            Duration::from_secs(600),
            Duration::from_secs(600),
            false,
            false,
        )
        .await;

        // Capture a poll target BEFORE SetSessionUnread runs (simulating an in-flight poll
        // that cloned the pre-mutation tracker with unread_completion = false).
        let (scan_gen, eligible, tracked_local_ids) = {
            let mut fleet = core.inner.fleet.lock().await;
            let (scan_gen, eligible) = fleet.begin_local_scan();
            let tracked: HashSet<String> = fleet
                .sessions
                .keys()
                .filter_map(|k| k.strip_prefix("local:").map(str::to_string))
                .collect();
            (scan_gen, eligible, tracked)
        };
        let report = core
            .inner
            .local
            .discover_active_and_tracked_report(&tracked_local_ids)
            .await
            .expect("discover local");
        let unreadable: HashSet<String> = report
            .unreadable_session_ids
            .into_iter()
            .map(|id| format!("local:{id}"))
            .collect();
        let discovered: Vec<SessionRuntime> = report
            .sessions
            .into_iter()
            .map(runtime_from_local)
            .collect();
        let commit = commit_scope_and_collect_polls(
            &core.inner,
            DiscoveryScope::Local {
                scan_gen,
                eligible_at_scan_start: eligible,
                complete: report.complete,
                unreadable_keys: unreadable,
            },
            discovered,
            None,
        )
        .await;
        assert!(
            commit
                .poll_targets
                .iter()
                .any(|t| t.runtime.summary.session_key == session_key),
            "expected poll target for session"
        );

        // User marks the session unread while the earlier poll is still in flight.
        let res = core
            .rpc(json!({
                "type": "set_session_unread",
                "session_key": session_key,
                "unread": true,
            }))
            .await;
        assert_eq!(res["ok"], json!(true), "set_session_unread failed: {res}");

        // Now the stale in-flight poll completes and attempts to apply its outcome.
        let applied = run_polls_and_apply(&core.inner, commit.poll_targets).await;
        assert!(
            !applied,
            "stale in-flight poll must not mutate session summary after SetSessionUnread"
        );

        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get(&session_key).expect("session runtime");
            assert!(
                rt.summary.activity.unread_completion,
                "stale in-flight poll must not clobber unread_completion"
            );
            assert!(
                fleet
                    .bg_trackers
                    .get(&session_key)
                    .is_some_and(|t| t.activity.unread_completion()),
                "stale in-flight poll must not clobber bg_tracker"
            );
        }

        // A subsequent fresh poll with a newer poll_gen also preserves unread_completion.
        refresh_local_fleet(&core.inner, false)
            .await
            .expect("refresh after stale poll");
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get(&session_key).expect("session runtime");
            assert!(
                rt.summary.activity.unread_completion,
                "fresh poll after SetSessionUnread must preserve unread_completion"
            );
        }

        drop(core);
        handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn stopped_session_discovery_refresh_preserves_set_session_unread() {
        let (tmp, core, handle, session_key) = setup_reap_test_core_with_opts(
            "0unread03",
            Duration::from_secs(600),
            Duration::from_secs(600),
            false,
            false,
        )
        .await;

        // Shut down the daemon and refresh so the session transitions to Stopped.
        handle.shutdown().await;
        refresh_local_fleet(&core.inner, false)
            .await
            .expect("refresh after shutdown");
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get(&session_key).expect("stopped session");
            assert_eq!(rt.summary.lifecycle, SessionLifecycleState::Stopped);
        }

        // Mark the stopped session unread.
        let res = core
            .rpc(json!({
                "type": "set_session_unread",
                "session_key": session_key,
                "unread": true,
            }))
            .await;
        assert_eq!(res["ok"], json!(true), "set_session_unread failed: {res}");

        // Subsequent discovery refreshes of the stopped session must preserve unread_completion.
        refresh_local_fleet(&core.inner, false)
            .await
            .expect("discovery refresh on stopped session");
        {
            let fleet = core.inner.fleet.lock().await;
            let rt = fleet.sessions.get(&session_key).expect("stopped session");
            assert_eq!(rt.summary.lifecycle, SessionLifecycleState::Stopped);
            assert!(
                rt.summary.activity.unread_completion,
                "discovery refresh on stopped session must preserve unread_completion"
            );
        }

        drop(core);
        let _ = std::fs::remove_dir_all(&tmp);
    }
}

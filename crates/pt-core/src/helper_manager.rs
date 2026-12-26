//! Per-host SSH helper lifecycle manager (`HelperManager`), remote watch registry, and remote PTY registry.
//!
//! Lazily spawns and caches one [`HelperClient`] per SSH `host_id` (e.g. `"ssh:devbox"`),
//! shared across all sessions on that host. Manages:
//! - Remote file watches (H6): routing events into `StreamHub`, emitting rescan signals
//!   on overflow, and automatically re-arming watches + emitting rescan on helper reconnect.
//! - Remote integrated terminals (H7): routing `PtyOutput` / `PtyExit` into `StreamHub`
//!   with synchronized scrollback, closing remote PTYs on session archive, and marking
//!   prior remote PTYs ended on helper disconnect or reconnect.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use pt_bridge::{
    AppendPromptHistoryResponse, ArtifactEntry, ConfigWatcherStatus, FsWatchEvent,
    FsWatchEventKind, FsWatchResponse, PromptHistoryResponse, RpcError, SshHostConfig,
    TerminalAttachResponse, TerminalInfo,
};
use pt_fleet::{ExportSessionFormat, FleetError, HostFsError, SshRunner};
use pt_host::{
    ControlRequest, ControlResponse, HelperClient, HelperClientConfig, HelperClientError,
    HelperEvent, HelperWireError, ProtocolError, PtyError, ScrollbackRing, StreamHub, WatcherError,
    DEFAULT_HELPER_CONNECT_TIMEOUT, DEFAULT_HELPER_RPC_TIMEOUT, DEFAULT_SCROLLBACK_BYTES,
    HELPER_PROTOCOL_VERSION, MAX_ARTIFACT_BYTES,
};
use thiserror::Error;
use tokio::io::AsyncWriteExt;
use tokio::sync::{broadcast, mpsc, watch, Mutex as AsyncMutex};
use tokio::task::JoinHandle;
use uuid::Uuid;

const HELPER_MISSING_MARKER: &str = "PT-SSH-HELPER-MISSING";
const RECONNECT_INITIAL_BACKOFF: Duration = Duration::from_millis(100);
const RECONNECT_MAX_BACKOFF: Duration = Duration::from_secs(5);
const REARM_INITIAL_BACKOFF: Duration = Duration::from_millis(100);
const REARM_MAX_BACKOFF: Duration = Duration::from_secs(2);
const REARM_MAX_RETRIES: usize = 5;
const REMOTE_PTY_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const DEFAULT_PTY_EXIT_RESYNC_DEADLINE: Duration = Duration::from_secs(5);
const MAX_PENDING_REMOTE_PROMPTS_PER_PROJECT: usize = 256;

/// Remote environment metadata returned by the helper's `Hello` handshake.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteHelperEnvInfo {
    pub protocol_version: u32,
    pub pid: u32,
    pub os: String,
    pub arch: String,
    pub home_dir: Option<String>,
    pub config_root: Option<String>,
}

/// Request parameters for reading a remote artifact or HTML subasset through `pt-ssh-helper`.
#[derive(Debug, Clone)]
pub(crate) struct RemoteArtifactReadRequest {
    pub project_path: String,
    pub declared_cwds: Vec<String>,
    pub session_dir: Option<String>,
    pub session_id: String,
    pub data_path: Option<String>,
    pub artifact_path: String,
    pub subasset_rel_path: String,
}

/// Result returned when streaming a remote artifact or subasset through `pt-ssh-helper`.
#[derive(Debug, Clone)]
pub(crate) struct RemoteArtifactStreamResult {
    pub resolved_path: String,
    pub project_rel_path: Option<String>,
    pub is_scratch: bool,
    pub bytes: Vec<u8>,
}

/// Errors returned when reading a remote artifact or subasset via `pt-ssh-helper`.
#[derive(Debug, Error)]
pub(crate) enum RemoteArtifactError {
    #[error("{0}")]
    HelperUnavailable(HelperConnectError),
    #[error("{0}")]
    InvalidPath(String),
    #[error("{0}")]
    AccessDenied(String),
    #[error("{0}")]
    NotFound(String),
    #[error("artifact size {size} exceeds limit of {max_bytes} bytes")]
    TooLarge { size: u64, max_bytes: u64 },
    #[error("{0}")]
    Transport(String),
}

/// Errors returned when exporting a remote session via `pt-ssh-helper`.
#[derive(Debug, Error)]
pub(crate) enum RemoteExportError {
    #[error("{0}")]
    HelperUnavailable(HelperConnectError),
    #[error("{0}")]
    InvalidArgument(String),
    #[error("{0}")]
    Failed(String),
}

/// Remote config-watch and environment events surfaced by [`HelperManager`] to `pt-core`.
#[derive(Debug, Clone)]
pub(crate) enum RemoteConfigEvent {
    /// Initial or reconnected config watch started on `host_id`.
    WatchStarted {
        host_id: String,
        status: ConfigWatcherStatus,
        fingerprint: Option<String>,
    },
    /// Live config file change event pushed by `pt-ssh-helper`.
    ConfigChanged {
        host_id: String,
        #[allow(dead_code)]
        config_path: Option<String>,
        #[allow(dead_code)]
        generation: u64,
        fingerprint: Option<String>,
    },
    /// Remote config watcher status update (active/failed).
    WatchStatus {
        host_id: String,
        status: ConfigWatcherStatus,
    },
    /// Helper connected and reported remote environment metadata (including `config_root`).
    EnvInfo {
        host_id: String,
        env_info: RemoteHelperEnvInfo,
    },
}

pub(crate) type RemoteConfigEventHandler = Arc<dyn Fn(RemoteConfigEvent) + Send + Sync>;
/// Errors returned when obtaining or launching a per-host [`HelperClient`].
#[derive(Debug, Error)]
pub enum HelperConnectError {
    #[error("SSH host is not configured ({0})")]
    UnconfiguredHost(String),
    #[error("SSH helper is not installed on {0}")]
    NotInstalled(String),
    #[error("SSH helper protocol mismatch on {host_id}: expected v{expected}, got v{actual}")]
    ProtocolMismatch {
        host_id: String,
        expected: u32,
        actual: u32,
    },
    #[error("SSH duplex exec stream is not supported for {0}")]
    UnsupportedTransport(String),
    #[error("failed to connect to SSH helper on {host_id}: {message}")]
    Transport { host_id: String, message: String },
}

impl HelperConnectError {
    /// Convert a helper connection error into a [`HostFsError`].
    ///
    /// Missing/outdated/unconfigured helpers degrade cleanly to
    /// [`HostFsError::UnsupportedRemote`] so agentless hosts keep working.
    pub fn into_host_fs_error(self) -> HostFsError {
        match self {
            Self::UnconfiguredHost(host_id)
            | Self::NotInstalled(host_id)
            | Self::UnsupportedTransport(host_id) => HostFsError::UnsupportedRemote(host_id),
            Self::ProtocolMismatch { host_id, .. } => HostFsError::UnsupportedRemote(host_id),
            Self::Transport { host_id, message } => {
                HostFsError::Io(std::io::Error::other(format!(
                    "SSH helper transport error on {host_id}: {message}"
                )))
            }
        }
    }

    /// Convert a helper connection error into a [`WatcherError`].
    ///
    /// Missing/outdated/unconfigured helpers degrade cleanly to
    /// [`WatcherError::UnsupportedRemote`] so agentless hosts keep working.
    pub fn into_watcher_error(self) -> WatcherError {
        match self {
            Self::UnconfiguredHost(host_id)
            | Self::NotInstalled(host_id)
            | Self::UnsupportedTransport(host_id)
            | Self::ProtocolMismatch { host_id, .. } => WatcherError::UnsupportedRemote(host_id),
            Self::Transport { host_id, message } => {
                WatcherError::Io(std::io::Error::other(format!(
                    "SSH helper transport error on {host_id}: {message}"
                )))
            }
        }
    }

    /// Convert a helper connection error into a [`PtyError`].
    ///
    /// Missing/outdated/unconfigured helpers degrade cleanly to
    /// [`PtyError::UnsupportedRemote`] so agentless hosts keep working.
    pub fn into_pty_error(self) -> PtyError {
        match self {
            Self::UnconfiguredHost(host_id)
            | Self::NotInstalled(host_id)
            | Self::UnsupportedTransport(host_id)
            | Self::ProtocolMismatch { host_id, .. } => PtyError::UnsupportedRemote(host_id),
            Self::Transport { host_id, message } => {
                PtyError::Io(format!("SSH helper transport error on {host_id}: {message}"))
            }
        }
    }

    /// Convert a helper connection error into a prompt-history [`RpcError`].
    ///
    /// Missing/outdated/unconfigured helpers degrade cleanly to `unsupported_remote`
    /// so agentless hosts keep working.
    pub fn into_prompt_history_rpc_error(self) -> RpcError {
        match self {
            Self::UnconfiguredHost(host_id)
            | Self::NotInstalled(host_id)
            | Self::UnsupportedTransport(host_id)
            | Self::ProtocolMismatch { host_id, .. } => RpcError {
                code: "unsupported_remote".to_string(),
                message: format!("Prompt history is not available on {host_id} without the SSH helper"),
                http_status: None,
                retryable: Some(false),
                raw: Some(serde_json::json!({ "host_id": host_id })),
            },
            Self::Transport { host_id, message } => RpcError {
                code: "io_error".to_string(),
                message: format!("SSH helper transport error on {host_id}: {message}"),
                http_status: None,
                retryable: Some(true),
                raw: Some(serde_json::json!({ "host_id": host_id })),
            },
        }
    }
    fn is_permanent(&self) -> bool {
        matches!(
            self,
            Self::UnconfiguredHost(_)
                | Self::NotInstalled(_)
                | Self::ProtocolMismatch { .. }
                | Self::UnsupportedTransport(_)
        )
    }
}

fn helper_client_error_to_pty(err: HelperClientError, terminal_id: Option<&str>) -> PtyError {
    match err {
        HelperClientError::Remote(wire) => match wire {
            HelperWireError::SessionArchived { message } => PtyError::SessionArchived(message),
            HelperWireError::PathOutsideRoot { message } => PtyError::PathOutsideRoot(message),
            HelperWireError::InvalidArgument { message } => PtyError::InvalidArgument(message),
            HelperWireError::PtyNotFound { message } => PtyError::NotFound(message),
            HelperWireError::PtyClosed { message } => PtyError::TerminalClosed(message),
            HelperWireError::Unsupported { message } => PtyError::UnsupportedRemote(message),
            other => PtyError::Io(other.to_string()),
        },
        HelperClientError::Disconnected => match terminal_id {
            Some(tid) => PtyError::TerminalClosed(tid.to_string()),
            None => PtyError::Io("SSH helper connection closed".to_string()),
        },
        HelperClientError::ProtocolMismatch { expected, actual } => PtyError::UnsupportedRemote(
            format!("helper protocol mismatch (expected v{expected}, got v{actual})"),
        ),
        other => PtyError::Io(other.to_string()),
    }
}

// ============================================================================
// Remote PTY Registry (H7)
// ============================================================================

struct RemotePtyEntry {
    terminal_id: String,
    host_id: String,
    connection_gen: u64,
    session_key: String,
    stream_name: String,
    cwd: String,
    created_seq: u64,
    cols: u16,
    rows: u16,
    alive: bool,
    pid: Option<u32>,
    terminating: Arc<AtomicBool>,
    scrollback: ScrollbackRing,
    registered: bool,
    closing_ops: usize,
    last_remote_seq: Option<u64>,
    resync_needed: bool,
    resync_in_flight: bool,
    resync_buffer: std::collections::VecDeque<(u64, Vec<u8>)>,
    resync_buffer_bytes: usize,
    deferred_exit_reason: Option<String>,
    deferred_exit_deadline: Option<tokio::time::Instant>,
    exit_deadline_tx: watch::Sender<Option<tokio::time::Instant>>,
    eof_emitted: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ResyncRetryState {
    Stop,
    RetryAlive,
    RetryExited,
}

impl RemotePtyEntry {
    fn is_closing(&self) -> bool {
        self.closing_ops > 0
    }

    fn is_resyncing(&self) -> bool {
        self.resync_needed || self.resync_in_flight
    }

    fn push_resync_frame(&mut self, remote_seq: u64, bytes: &[u8]) {
        if remote_seq == 0 || bytes.is_empty() {
            return;
        }
        if self.resync_buffer_bytes + bytes.len() > DEFAULT_SCROLLBACK_BYTES {
            self.resync_needed = true;
            while !self.resync_buffer.is_empty()
                && self.resync_buffer_bytes + bytes.len() > DEFAULT_SCROLLBACK_BYTES
            {
                if let Some((_, dropped)) = self.resync_buffer.pop_front() {
                    self.resync_buffer_bytes =
                        self.resync_buffer_bytes.saturating_sub(dropped.len());
                }
            }
        }
        if bytes.len() <= DEFAULT_SCROLLBACK_BYTES {
            self.resync_buffer_bytes += bytes.len();
            self.resync_buffer.push_back((remote_seq, bytes.to_vec()));
        }
    }

    fn clear_resync_buffer(&mut self) {
        self.resync_buffer.clear();
        self.resync_buffer_bytes = 0;
    }

    fn info(&self) -> TerminalInfo {
        TerminalInfo {
            terminal_id: self.terminal_id.clone(),
            stream_name: self.stream_name.clone(),
            cwd: self.cwd.clone(),
            cols: self.cols,
            rows: self.rows,
            alive: self.alive,
        }
    }

    fn attach(&self) -> TerminalAttachResponse {
        let (bytes, scrollback_seq) = self.scrollback.snapshot();
        TerminalAttachResponse {
            terminal: self.info(),
            scrollback_base64: BASE64.encode(&bytes),
            scrollback_seq,
        }
    }
}

#[derive(Default)]
struct RemotePtyState {
    next_seq: u64,
    terminals: HashMap<String, RemotePtyEntry>,
    /// Closed/archived `(host_id, connection_gen, terminal_id)` tombstones kept for the
    /// lifetime of the connection generation so late in-transit events never resurrect entries.
    closed_tombstones: HashSet<(String, u64, String)>,
    /// Count of in-flight `PtySpawn` RPCs per `(host_id, connection_gen)` so early events
    /// are only buffered while a spawn is actually pending on that connection generation.
    pending_spawns: HashMap<(String, u64), usize>,
    /// Monotonic broadcast-lag counter per `(host_id, connection_gen)` so spawns racing
    /// with broadcast lag trigger an immediate `PtyAttach` resync upon registration.
    host_lag_gen: HashMap<(String, u64), u64>,
    archived_sessions: HashSet<String>,
}

struct PendingSpawnGuard {
    registry: Arc<RemotePtyRegistry>,
    host_id: String,
    connection_gen: u64,
    start_lag_gen: u64,
}

impl PendingSpawnGuard {
    fn start_lag_gen(&self) -> u64 {
        self.start_lag_gen
    }
}

impl Drop for PendingSpawnGuard {
    fn drop(&mut self) {
        let mut state = self
            .registry
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let key = (self.host_id.clone(), self.connection_gen);
        let remaining = match state.pending_spawns.get_mut(&key) {
            Some(count) => {
                *count = count.saturating_sub(1);
                *count
            }
            None => 0,
        };
        if remaining == 0 {
            state.pending_spawns.remove(&key);
            let stale_ids: Vec<String> = state
                .terminals
                .iter()
                .filter(|(_, e)| {
                    !e.registered
                        && e.host_id == self.host_id
                        && e.connection_gen == self.connection_gen
                })
                .map(|(id, _)| id.clone())
                .collect();
            for id in stale_ids {
                if let Some(entry) = state.terminals.remove(&id) {
                    entry.terminating.store(true, Ordering::SeqCst);
                    self.registry
                        .streams
                        .close(&entry.stream_name, Some("spawn_aborted".to_string()));
                }
            }
        }
    }
}

struct RemotePtyRegistry {
    streams: StreamHub,
    exit_resync_deadline: Duration,
    state: StdMutex<RemotePtyState>,
}

impl RemotePtyRegistry {
    #[cfg(test)]
    fn new(streams: StreamHub) -> Self {
        Self::with_exit_resync_deadline(streams, DEFAULT_PTY_EXIT_RESYNC_DEADLINE)
    }

    fn with_exit_resync_deadline(streams: StreamHub, exit_resync_deadline: Duration) -> Self {
        Self {
            streams,
            exit_resync_deadline,
            state: StdMutex::new(RemotePtyState::default()),
        }
    }

    fn emit_eof_once(&self, entry: &mut RemotePtyEntry, reason: String) {
        entry.alive = false;
        entry.resync_needed = false;
        entry.resync_in_flight = false;
        entry.deferred_exit_reason = None;
        entry.deferred_exit_deadline = None;
        entry.clear_resync_buffer();
        if !entry.eof_emitted {
            entry.eof_emitted = true;
            self.streams
                .terminal_eof(&entry.stream_name, reason, &entry.terminating);
        }
    }

    fn is_session_archived(&self, session_key: &str) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .archived_sessions
            .contains(session_key)
    }

    fn begin_spawn(
        self: &Arc<Self>,
        host_id: &str,
        connection_gen: u64,
    ) -> PendingSpawnGuard {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let key = (host_id.to_string(), connection_gen);
        let start_lag_gen = state.host_lag_gen.get(&key).copied().unwrap_or(0);
        *state.pending_spawns.entry(key).or_insert(0) += 1;
        PendingSpawnGuard {
            registry: Arc::clone(self),
            host_id: host_id.to_string(),
            connection_gen,
            start_lag_gen,
        }
    }

    fn record_closed_tombstone(&self, host_id: &str, connection_gen: u64, terminal_id: &str) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.closed_tombstones.insert((
            host_id.to_string(),
            connection_gen,
            terminal_id.to_string(),
        ));
        if let Some(entry) = state.terminals.remove(terminal_id) {
            entry.terminating.store(true, Ordering::SeqCst);
            self.streams
                .close(&entry.stream_name, Some("session_archived".to_string()));
        }
    }

    fn register_terminal(
        &self,
        host_id: &str,
        connection_gen: u64,
        session_key: &str,
        terminal: TerminalInfo,
        pid: Option<u32>,
        start_lag_gen: u64,
    ) -> Result<(TerminalInfo, bool), PtyError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.archived_sessions.contains(session_key) {
            return Err(PtyError::SessionArchived(session_key.to_string()));
        }
        state.next_seq += 1;
        let created_seq = state.next_seq;
        let tid = terminal.terminal_id.clone();
        let current_lag_gen = state
            .host_lag_gen
            .get(&(host_id.to_string(), connection_gen))
            .copied()
            .unwrap_or(0);
        let lagged_during_spawn = current_lag_gen != start_lag_gen;

        if let Some(existing) = state.terminals.get_mut(&tid) {
            // Preserve any early PtyOutput scrollback / PtyExit state that arrived on the
            // event pump before this registration task was scheduled.
            existing.host_id = host_id.to_string();
            existing.connection_gen = connection_gen;
            existing.session_key = session_key.to_string();
            existing.stream_name = terminal.stream_name;
            existing.cwd = terminal.cwd;
            existing.created_seq = created_seq;
            existing.cols = terminal.cols;
            existing.rows = terminal.rows;
            existing.alive = existing.alive && terminal.alive;
            existing.pid = pid;
            existing.registered = true;
            if existing
                .deferred_exit_deadline
                .is_some_and(|d| tokio::time::Instant::now() >= d)
            {
                if let Some(reason) = existing.deferred_exit_reason.take() {
                    self.emit_eof_once(existing, reason);
                }
            }
            if lagged_during_spawn && existing.alive {
                existing.resync_needed = true;
            }
            let trigger_resync = if !existing.eof_emitted
                && existing.resync_needed
                && !existing.resync_in_flight
                && (existing.alive || existing.deferred_exit_reason.is_some())
            {
                existing.resync_in_flight = true;
                true
            } else {
                false
            };
            return Ok((existing.info(), trigger_resync));
        }

        let trigger_resync = lagged_during_spawn && terminal.alive;
        let (exit_deadline_tx, _) = watch::channel(None);
        let entry = RemotePtyEntry {
            terminal_id: tid.clone(),
            host_id: host_id.to_string(),
            connection_gen,
            session_key: session_key.to_string(),
            stream_name: terminal.stream_name,
            cwd: terminal.cwd,
            created_seq,
            cols: terminal.cols,
            rows: terminal.rows,
            alive: terminal.alive,
            pid,
            terminating: Arc::new(AtomicBool::new(false)),
            scrollback: ScrollbackRing::new(DEFAULT_SCROLLBACK_BYTES),
            registered: true,
            closing_ops: 0,
            last_remote_seq: None,
            resync_needed: trigger_resync,
            resync_in_flight: trigger_resync,
            resync_buffer: std::collections::VecDeque::new(),
            resync_buffer_bytes: 0,
            deferred_exit_reason: None,
            deferred_exit_deadline: None,
            exit_deadline_tx,
            eof_emitted: false,
        };
        let info = entry.info();
        state.terminals.insert(tid, entry);
        Ok((info, trigger_resync))
    }

    /// Process a `PtyOutput` event from the helper. Returns `true` if a sequence gap was
    /// detected and the caller should trigger an asynchronous `PtyAttach` resynchronization.
    fn on_pty_output(
        &self,
        host_id: &str,
        connection_gen: u64,
        terminal_id: &str,
        remote_seq: u64,
        bytes: &[u8],
    ) -> bool {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.closed_tombstones.contains(&(
            host_id.to_string(),
            connection_gen,
            terminal_id.to_string(),
        )) {
            return false;
        }
        if !state.terminals.contains_key(terminal_id) {
            let spawn_pending = state
                .pending_spawns
                .get(&(host_id.to_string(), connection_gen))
                .copied()
                .unwrap_or(0)
                > 0;
            if !spawn_pending {
                return false;
            }
            let (exit_deadline_tx, _) = watch::channel(None);
            state.terminals.insert(
                terminal_id.to_string(),
                RemotePtyEntry {
                    terminal_id: terminal_id.to_string(),
                    host_id: host_id.to_string(),
                    connection_gen,
                    session_key: String::new(),
                    stream_name: format!("terminal:{terminal_id}"),
                    cwd: String::new(),
                    created_seq: 0,
                    cols: pt_host::pty::DEFAULT_PTY_COLS,
                    rows: pt_host::pty::DEFAULT_PTY_ROWS,
                    alive: true,
                    pid: None,
                    terminating: Arc::new(AtomicBool::new(false)),
                    scrollback: ScrollbackRing::new(DEFAULT_SCROLLBACK_BYTES),
                    registered: false,
                    closing_ops: 0,
                    last_remote_seq: None,
                    resync_needed: false,
                    resync_in_flight: false,
                    resync_buffer: std::collections::VecDeque::new(),
                    resync_buffer_bytes: 0,
                    deferred_exit_reason: None,
                    deferred_exit_deadline: None,
                    exit_deadline_tx,
                    eof_emitted: false,
                },
            );
        }
        let Some(entry) = state.terminals.get_mut(terminal_id) else {
            return false;
        };
        if entry.host_id != host_id || entry.connection_gen != connection_gen || entry.eof_emitted {
            return false;
        }
        if remote_seq > 0 {
            if let Some(prev) = entry.last_remote_seq {
                if remote_seq <= prev {
                    return false;
                }
            }
            let gap_dropped = match entry.last_remote_seq {
                None if remote_seq > 1 => Some(remote_seq - 1),
                Some(prev) if remote_seq > prev + 1 => Some(remote_seq - prev - 1),
                _ => None,
            };
            entry.last_remote_seq = Some(remote_seq);
            if let Some(dropped) = gap_dropped {
                self.streams
                    .push_terminal_overflow(&entry.stream_name, dropped, &entry.terminating);
                entry.resync_needed = true;
            }
        }
        if entry.is_resyncing() {
            entry.push_resync_frame(remote_seq, bytes);
        }
        if let Some(stats) =
            self.streams
                .push_terminal_bytes(&entry.stream_name, bytes, &entry.terminating)
        {
            entry.scrollback.push(bytes, stats.seq);
        }
        if entry.resync_needed && !entry.resync_in_flight && entry.registered && entry.alive {
            entry.resync_in_flight = true;
            true
        } else {
            false
        }
    }

    /// Process a `PtyOverflow` event from the helper. Returns `true` if the caller should
    /// trigger an asynchronous `PtyAttach` resynchronization.
    fn on_pty_overflow(
        &self,
        host_id: &str,
        connection_gen: u64,
        terminal_id: &str,
        remote_seq: u64,
        dropped: u64,
    ) -> bool {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.closed_tombstones.contains(&(
            host_id.to_string(),
            connection_gen,
            terminal_id.to_string(),
        )) {
            return false;
        }
        let Some(entry) = state.terminals.get_mut(terminal_id) else {
            return false;
        };
        if entry.host_id != host_id || entry.connection_gen != connection_gen || entry.eof_emitted {
            return false;
        }
        if remote_seq > 0 {
            entry.last_remote_seq = Some(entry.last_remote_seq.unwrap_or(0).max(remote_seq));
        }
        self.streams
            .push_terminal_overflow(&entry.stream_name, dropped.max(1), &entry.terminating);
        entry.resync_needed = true;
        if !entry.resync_in_flight && entry.registered && entry.alive {
            entry.resync_in_flight = true;
            true
        } else {
            false
        }
    }

    /// Process a `PtyExit` event from the helper. Returns `Some(deadline)` if EOF was newly
    /// deferred behind an active (or pre-registration pending) resync so the caller can arm a
    /// generation-checked expiry timer.
    fn on_pty_exit(
        &self,
        host_id: &str,
        connection_gen: u64,
        terminal_id: &str,
        exit_code: Option<i32>,
    ) -> Option<tokio::time::Instant> {
        let reason = match exit_code {
            Some(0) | None => "eof".to_string(),
            Some(code) => format!("exit:{code}"),
        };
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.closed_tombstones.contains(&(
            host_id.to_string(),
            connection_gen,
            terminal_id.to_string(),
        )) {
            return None;
        }
        if !state.terminals.contains_key(terminal_id) {
            let spawn_pending = state
                .pending_spawns
                .get(&(host_id.to_string(), connection_gen))
                .copied()
                .unwrap_or(0)
                > 0;
            if !spawn_pending {
                return None;
            }
            let (exit_deadline_tx, _) = watch::channel(None);
            state.terminals.insert(
                terminal_id.to_string(),
                RemotePtyEntry {
                    terminal_id: terminal_id.to_string(),
                    host_id: host_id.to_string(),
                    connection_gen,
                    session_key: String::new(),
                    stream_name: format!("terminal:{terminal_id}"),
                    cwd: String::new(),
                    created_seq: 0,
                    cols: pt_host::pty::DEFAULT_PTY_COLS,
                    rows: pt_host::pty::DEFAULT_PTY_ROWS,
                    alive: false,
                    pid: None,
                    terminating: Arc::new(AtomicBool::new(false)),
                    scrollback: ScrollbackRing::new(DEFAULT_SCROLLBACK_BYTES),
                    registered: false,
                    closing_ops: 0,
                    last_remote_seq: None,
                    resync_needed: false,
                    resync_in_flight: false,
                    resync_buffer: std::collections::VecDeque::new(),
                    resync_buffer_bytes: 0,
                    deferred_exit_reason: None,
                    deferred_exit_deadline: None,
                    exit_deadline_tx,
                    eof_emitted: false,
                },
            );
        }
        let Some(entry) = state.terminals.get_mut(terminal_id) else {
            return None;
        };
        if entry.host_id != host_id || entry.connection_gen != connection_gen || entry.eof_emitted {
            return None;
        }
        entry.alive = false;
        // For registered entries, only defer EOF if a resync worker actively owns the repair
        // (`resync_in_flight`); for pre-registration entries, preserve deferral when
        // `resync_needed` is set because `register_terminal` will spawn the worker.
        let should_defer = if entry.registered {
            entry.resync_in_flight
        } else {
            entry.is_resyncing()
        };
        if should_defer {
            if entry.deferred_exit_reason.is_none() {
                let deadline = tokio::time::Instant::now() + self.exit_resync_deadline;
                entry.deferred_exit_reason = Some(reason);
                entry.deferred_exit_deadline = Some(deadline);
                let _ = entry.exit_deadline_tx.send_replace(Some(deadline));
                return Some(deadline);
            }
            None
        } else {
            self.emit_eof_once(entry, reason);
            None
        }
    }

    fn flush_deferred_exit_if_expired(
        &self,
        host_id: &str,
        connection_gen: u64,
        terminal_id: &str,
        expected_deadline: tokio::time::Instant,
    ) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(entry) = state.terminals.get_mut(terminal_id) else {
            return;
        };
        if entry.host_id != host_id
            || entry.connection_gen != connection_gen
            || entry.eof_emitted
            || entry.deferred_exit_deadline != Some(expected_deadline)
        {
            return;
        }
        if let Some(reason) = entry.deferred_exit_reason.take() {
            self.emit_eof_once(entry, reason);
        }
    }

    fn mark_host_ptys_for_resync(
        &self,
        host_id: &str,
        connection_gen: u64,
        skipped: u64,
    ) -> Vec<String> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *state
            .host_lag_gen
            .entry((host_id.to_string(), connection_gen))
            .or_insert(0) += 1;
        let mut to_resync = Vec::new();
        for entry in state.terminals.values_mut() {
            if entry.registered
                && entry.alive
                && entry.host_id == host_id
                && entry.connection_gen == connection_gen
            {
                self.streams.push_terminal_overflow(
                    &entry.stream_name,
                    skipped.max(1),
                    &entry.terminating,
                );
                entry.resync_needed = true;
                if !entry.resync_in_flight {
                    entry.resync_in_flight = true;
                    to_resync.push(entry.terminal_id.clone());
                }
            }
        }
        to_resync
    }

    fn prepare_resync_pass(
        &self,
        host_id: &str,
        connection_gen: u64,
        terminal_id: &str,
    ) -> Option<watch::Receiver<Option<tokio::time::Instant>>> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = state.terminals.get_mut(terminal_id)?;
        if entry.host_id != host_id || entry.connection_gen != connection_gen {
            return None;
        }
        if entry.eof_emitted {
            entry.resync_needed = false;
            entry.resync_in_flight = false;
            entry.deferred_exit_reason = None;
            entry.deferred_exit_deadline = None;
            entry.clear_resync_buffer();
            return None;
        }
        if entry
            .deferred_exit_deadline
            .is_some_and(|d| tokio::time::Instant::now() >= d)
        {
            if let Some(reason) = entry.deferred_exit_reason.take() {
                self.emit_eof_once(entry, reason);
            } else {
                entry.resync_needed = false;
                entry.resync_in_flight = false;
                entry.deferred_exit_deadline = None;
                entry.clear_resync_buffer();
            }
            return None;
        }
        if !entry.registered || (!entry.alive && entry.deferred_exit_reason.is_none()) {
            entry.resync_needed = false;
            entry.resync_in_flight = false;
            entry.clear_resync_buffer();
            return None;
        }
        entry.resync_needed = false;
        Some(entry.exit_deadline_tx.subscribe())
    }

    /// Apply an authoritative `PtyAttach` snapshot from the helper. Returns `true` if
    /// another overflow/lag occurred while `PtyAttach` was in flight and a follow-up pass is needed.
    fn apply_attach_resync(
        &self,
        host_id: &str,
        connection_gen: u64,
        terminal_id: &str,
        terminal: TerminalInfo,
        scrollback_bytes: &[u8],
        remote_scrollback_seq: u64,
    ) -> bool {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(entry) = state.terminals.get_mut(terminal_id) else {
            return false;
        };
        if entry.host_id != host_id || entry.connection_gen != connection_gen {
            return false;
        }
        if entry.eof_emitted {
            entry.resync_needed = false;
            entry.resync_in_flight = false;
            entry.deferred_exit_reason = None;
            entry.deferred_exit_deadline = None;
            entry.clear_resync_buffer();
            return false;
        }
        let local_seq = if entry.alive || entry.deferred_exit_reason.is_some() {
            self.streams
                .push_terminal_overflow(&entry.stream_name, 1, &entry.terminating)
                .map(|stats| stats.seq)
                .unwrap_or_else(|| self.streams.current_seq(&entry.stream_name))
        } else {
            self.streams.current_seq(&entry.stream_name)
        };
        entry
            .scrollback
            .reset_with_snapshot(scrollback_bytes, local_seq);
        let mut max_replayed_seq = remote_scrollback_seq;
        for (seq, bytes) in &entry.resync_buffer {
            if *seq > remote_scrollback_seq {
                entry.scrollback.push(bytes, local_seq);
                max_replayed_seq = max_replayed_seq.max(*seq);
            }
        }
        entry.cols = terminal.cols;
        entry.rows = terminal.rows;
        if max_replayed_seq > 0 {
            entry.last_remote_seq = Some(
                entry
                    .last_remote_seq
                    .unwrap_or(0)
                    .max(max_replayed_seq),
            );
        }
        if let Some(reason) = entry.deferred_exit_reason.take() {
            let deadline_expired = entry
                .deferred_exit_deadline
                .is_some_and(|d| tokio::time::Instant::now() >= d);
            if entry.resync_needed && terminal.alive && !deadline_expired {
                entry.deferred_exit_reason = Some(reason);
                entry
                    .resync_buffer
                    .retain(|(seq, _)| *seq > remote_scrollback_seq);
                entry.resync_buffer_bytes =
                    entry.resync_buffer.iter().map(|(_, b)| b.len()).sum();
                return true;
            }
            self.emit_eof_once(entry, reason);
            return false;
        }
        if !terminal.alive && entry.alive {
            self.emit_eof_once(entry, "eof".to_string());
            return false;
        }
        if entry.resync_needed && entry.alive {
            entry
                .resync_buffer
                .retain(|(seq, _)| *seq > remote_scrollback_seq);
            entry.resync_buffer_bytes = entry.resync_buffer.iter().map(|(_, b)| b.len()).sum();
            true
        } else {
            entry.resync_in_flight = false;
            entry.clear_resync_buffer();
            false
        }
    }

    fn mark_terminal_exited(
        &self,
        host_id: &str,
        connection_gen: u64,
        terminal_id: &str,
        reason: &str,
    ) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(entry) = state.terminals.get_mut(terminal_id) else {
            return;
        };
        if entry.host_id != host_id || entry.connection_gen != connection_gen {
            return;
        }
        let deferred = entry.deferred_exit_reason.take();
        if !entry.eof_emitted && (entry.alive || deferred.is_some()) {
            let eof_reason = deferred.unwrap_or_else(|| reason.to_string());
            self.emit_eof_once(entry, eof_reason);
        } else {
            entry.resync_needed = false;
            entry.resync_in_flight = false;
            entry.deferred_exit_deadline = None;
            entry.clear_resync_buffer();
        }
    }

    fn mark_resync_retry_pending(
        &self,
        host_id: &str,
        connection_gen: u64,
        terminal_id: &str,
    ) -> ResyncRetryState {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(entry) = state.terminals.get_mut(terminal_id) else {
            return ResyncRetryState::Stop;
        };
        if entry.host_id != host_id || entry.connection_gen != connection_gen {
            return ResyncRetryState::Stop;
        }
        if entry.eof_emitted {
            entry.resync_needed = false;
            entry.resync_in_flight = false;
            entry.deferred_exit_reason = None;
            entry.deferred_exit_deadline = None;
            entry.clear_resync_buffer();
            return ResyncRetryState::Stop;
        }
        if entry
            .deferred_exit_deadline
            .is_some_and(|d| tokio::time::Instant::now() >= d)
        {
            if let Some(reason) = entry.deferred_exit_reason.take() {
                self.emit_eof_once(entry, reason);
            } else {
                entry.resync_needed = false;
                entry.resync_in_flight = false;
                entry.deferred_exit_deadline = None;
                entry.clear_resync_buffer();
            }
            return ResyncRetryState::Stop;
        }
        if !entry.registered || (!entry.alive && entry.deferred_exit_reason.is_none()) {
            entry.resync_needed = false;
            entry.resync_in_flight = false;
            entry.clear_resync_buffer();
            return ResyncRetryState::Stop;
        }
        entry.resync_needed = true;
        entry.resync_in_flight = true;
        if entry.alive {
            ResyncRetryState::RetryAlive
        } else {
            ResyncRetryState::RetryExited
        }
    }

    fn clear_resync_in_flight(&self, host_id: &str, connection_gen: u64, terminal_id: &str) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = state.terminals.get_mut(terminal_id) {
            if entry.host_id == host_id && entry.connection_gen == connection_gen {
                entry.resync_in_flight = false;
                if let Some(reason) = entry.deferred_exit_reason.take() {
                    self.emit_eof_once(entry, reason);
                } else {
                    // Worker is exiting (non-retryable error or shutdown): clear any stale
                    // `resync_needed` so no future exit can observe a dangling resync flag
                    // with no active worker.
                    entry.resync_needed = false;
                    entry.deferred_exit_deadline = None;
                    entry.clear_resync_buffer();
                }
            }
        }
    }

    fn mark_host_disconnected(&self, host_id: &str, max_connection_gen: u64) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut stale_unregistered = Vec::new();
        for (id, entry) in state.terminals.iter_mut() {
            if entry.host_id == host_id && entry.connection_gen <= max_connection_gen {
                let deferred = entry.deferred_exit_reason.take();
                entry.deferred_exit_deadline = None;
                if !entry.registered {
                    entry.resync_needed = false;
                    entry.resync_in_flight = false;
                    entry.clear_resync_buffer();
                    stale_unregistered.push(id.clone());
                } else if !entry.eof_emitted && (entry.alive || deferred.is_some()) {
                    let eof_reason =
                        deferred.unwrap_or_else(|| "helper_disconnected".to_string());
                    self.emit_eof_once(entry, eof_reason);
                } else {
                    entry.resync_needed = false;
                    entry.resync_in_flight = false;
                    entry.clear_resync_buffer();
                }
            }
        }
        for id in stale_unregistered {
            if let Some(entry) = state.terminals.remove(&id) {
                entry.terminating.store(true, Ordering::SeqCst);
                self.streams
                    .close(&entry.stream_name, Some("helper_disconnected".to_string()));
            }
        }
        state
            .closed_tombstones
            .retain(|(h, g, _)| !(h == host_id && *g <= max_connection_gen));
        state
            .host_lag_gen
            .retain(|(h, g), _| !(h == host_id && *g <= max_connection_gen));
    }

    fn has_terminal(&self, terminal_id: &str) -> bool {
        let state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state
            .terminals
            .get(terminal_id)
            .is_some_and(|e| e.registered)
    }

    fn pid(&self, terminal_id: &str) -> Option<u32> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .terminals
            .get(terminal_id)
            .and_then(|e| e.pid)
    }

    fn target_for_io(&self, terminal_id: &str) -> Result<(String, u64), PtyError> {
        let state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = state
            .terminals
            .get(terminal_id)
            .filter(|e| e.registered)
            .ok_or_else(|| PtyError::NotFound(terminal_id.to_string()))?;
        if !entry.alive || entry.is_closing() {
            return Err(PtyError::TerminalClosed(terminal_id.to_string()));
        }
        Ok((entry.host_id.clone(), entry.connection_gen))
    }

    fn update_size(&self, terminal_id: &str, cols: u16, rows: u16) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = state.terminals.get_mut(terminal_id) {
            entry.cols = cols;
            entry.rows = rows;
        }
    }

    fn attach(&self, terminal_id: &str) -> Result<TerminalAttachResponse, PtyError> {
        let state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = state
            .terminals
            .get(terminal_id)
            .filter(|e| e.registered)
            .ok_or_else(|| PtyError::NotFound(terminal_id.to_string()))?;
        Ok(entry.attach())
    }

    fn list(&self, session_key: &str) -> Vec<TerminalInfo> {
        let state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut entries: Vec<&RemotePtyEntry> = state
            .terminals
            .values()
            .filter(|e| e.registered && e.session_key == session_key)
            .collect();
        entries.sort_by_key(|e| e.created_seq);
        entries.into_iter().map(RemotePtyEntry::info).collect()
    }

    fn begin_close(&self, terminal_id: &str) -> Result<(String, u64), PtyError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = state
            .terminals
            .get_mut(terminal_id)
            .filter(|e| e.registered)
            .ok_or_else(|| PtyError::NotFound(terminal_id.to_string()))?;
        entry.closing_ops += 1;
        Ok((entry.host_id.clone(), entry.connection_gen))
    }

    fn abort_close(&self, terminal_id: &str, connection_gen: u64) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = state.terminals.get_mut(terminal_id) {
            if entry.connection_gen == connection_gen {
                entry.closing_ops = entry.closing_ops.saturating_sub(1);
            }
        }
    }

    fn complete_close(&self, terminal_id: &str, connection_gen: u64, reason: &str) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let matches = state
            .terminals
            .get(terminal_id)
            .is_some_and(|e| e.connection_gen == connection_gen);
        if !matches {
            return;
        }
        if let Some(entry) = state.terminals.remove(terminal_id) {
            entry.terminating.store(true, Ordering::SeqCst);
            self.streams
                .close(&entry.stream_name, Some(reason.to_string()));
            state.closed_tombstones.insert((
                entry.host_id,
                entry.connection_gen,
                entry.terminal_id,
            ));
        }
    }

    fn fence_archive_session(&self, session_key: &str) -> Vec<FencedRemotePty> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.archived_sessions.insert(session_key.to_string());
        let ids: Vec<String> = state
            .terminals
            .iter()
            .filter(|(_, e)| e.session_key == session_key)
            .map(|(id, _)| id.clone())
            .collect();
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(entry) = state.terminals.remove(&id) {
                state.closed_tombstones.insert((
                    entry.host_id.clone(),
                    entry.connection_gen,
                    entry.terminal_id.clone(),
                ));
                out.push(FencedRemotePty {
                    terminal_id: entry.terminal_id,
                    host_id: entry.host_id,
                    connection_gen: entry.connection_gen,
                    stream_name: entry.stream_name,
                    terminating: entry.terminating,
                });
            }
        }
        out
    }

    fn unarchive_session(&self, session_key: &str) {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .archived_sessions
            .remove(session_key);
    }

    fn close_all_local_streams(&self) -> Vec<FencedRemotePty> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let drained: Vec<RemotePtyEntry> = state.terminals.drain().map(|(_, e)| e).collect();
        let mut out = Vec::with_capacity(drained.len());
        for entry in drained {
            entry.terminating.store(true, Ordering::SeqCst);
            self.streams
                .close(&entry.stream_name, Some("shutdown".to_string()));
            state.closed_tombstones.insert((
                entry.host_id.clone(),
                entry.connection_gen,
                entry.terminal_id.clone(),
            ));
            out.push(FencedRemotePty {
                terminal_id: entry.terminal_id,
                host_id: entry.host_id,
                connection_gen: entry.connection_gen,
                stream_name: entry.stream_name,
                terminating: entry.terminating,
            });
        }
        out
    }
}

struct FencedRemotePty {
    terminal_id: String,
    host_id: String,
    connection_gen: u64,
    stream_name: String,
    terminating: Arc<AtomicBool>,
}

/// Remote terminals captured synchronously when fencing a session for archive,
/// so async remote `PtyClose` RPCs can run without touching terminals created
/// after a concurrent restore/unarchive.
pub(crate) struct ArchivedRemotePtys {
    helpers: Arc<HelperManager>,
    streams: StreamHub,
    entries: Vec<FencedRemotePty>,
}

impl ArchivedRemotePtys {
    pub(crate) async fn terminate(self) -> usize {
        let count = self.entries.len();
        for entry in self.entries {
            entry.terminating.store(true, Ordering::SeqCst);
            self.streams
                .close(&entry.stream_name, Some("session_archived".to_string()));
            if let Some(client) = self
                .helpers
                .active_client_for_gen(&entry.host_id, entry.connection_gen)
                .await
            {
                let _ = tokio::time::timeout(
                    REMOTE_PTY_CLOSE_TIMEOUT,
                    client.request(ControlRequest::PtyClose {
                        terminal_id: entry.terminal_id,
                    }),
                )
                .await;
            }
        }
        count
    }
}

// ============================================================================
// Per-Host Helper Manager (H4 / H5 / H6 / H7)
// ============================================================================

#[derive(Debug, Clone, Copy)]
pub(crate) struct HelperManagerTimeouts {
    pub(crate) connect: Duration,
    pub(crate) rpc: Duration,
    pub(crate) pty_close: Duration,
    pub(crate) pty_exit_resync_deadline: Duration,
    pub(crate) reconnect_initial_backoff: Duration,
    pub(crate) reconnect_max_backoff: Duration,
    pub(crate) rearm_initial_backoff: Duration,
    pub(crate) rearm_max_backoff: Duration,
    pub(crate) rearm_max_retries: usize,
}

impl Default for HelperManagerTimeouts {
    fn default() -> Self {
        Self {
            connect: DEFAULT_HELPER_CONNECT_TIMEOUT,
            rpc: DEFAULT_HELPER_RPC_TIMEOUT,
            pty_close: REMOTE_PTY_CLOSE_TIMEOUT,
            pty_exit_resync_deadline: DEFAULT_PTY_EXIT_RESYNC_DEADLINE,
            reconnect_initial_backoff: RECONNECT_INITIAL_BACKOFF,
            reconnect_max_backoff: RECONNECT_MAX_BACKOFF,
            rearm_initial_backoff: REARM_INITIAL_BACKOFF,
            rearm_max_backoff: REARM_MAX_BACKOFF,
            rearm_max_retries: REARM_MAX_RETRIES,
        }
    }
}

#[derive(Default)]
struct HostHelperSlot {
    client: Option<HelperClient>,
    env_info: Option<RemoteHelperEnvInfo>,
    last_config: Option<SshHostConfig>,
    generation: u64,
    manual_disconnect: bool,
    reconnect_active: bool,
}

#[derive(Debug, Clone)]
struct RemoteWatchEntry {
    host_id: String,
    root: String,
    paths: Vec<String>,
    stream_name: String,
    remote_watch_id: Option<String>,
    remote_gen: Option<u64>,
    op_lock: Arc<AsyncMutex<()>>,
}

#[derive(Default)]
struct RemoteWatchRegistry {
    by_local_id: HashMap<String, RemoteWatchEntry>,
    by_remote_id: HashMap<(String, String), String>,
}

#[derive(Default)]
struct ConfiguredHostsState {
    hosts: Option<HashMap<String, SshHostConfig>>,
    revisions: HashMap<String, u64>,
}

struct RemoteHistoryTask {
    config: Option<SshHostConfig>,
    config_rev: u64,
    prompt: String,
    entry_id: String,
}

/// Per-host registry managing lazy connections to `pt-ssh-helper --stdio`,
/// event forwarding, remote watch lifecycle/re-arming across reconnects, remote config
/// watching, and remote PTYs.
pub(crate) struct HelperManager {
    ssh_runner: Arc<dyn SshRunner>,
    streams: StreamHub,
    timeouts: HelperManagerTimeouts,
    configured_hosts: StdMutex<ConfiguredHostsState>,
    slots: StdMutex<HashMap<String, Arc<AsyncMutex<HostHelperSlot>>>>,
    live_clients: StdMutex<HashMap<String, HelperClient>>,
    event_tasks: StdMutex<HashMap<String, JoinHandle<()>>>,
    rearm_tasks: StdMutex<HashMap<String, JoinHandle<()>>>,
    remote_watches: StdMutex<RemoteWatchRegistry>,
    remote_ptys: Arc<RemotePtyRegistry>,
    remote_history_queues: StdMutex<HashMap<(String, String), mpsc::Sender<RemoteHistoryTask>>>,
    /// SSH `host_id`s with active remote config watching enabled, mapped to optional debounce override.
    config_watch_hosts: StdMutex<HashMap<String, Option<u64>>>,
    /// Last connection generation and status on which `ConfigWatchStart` was armed for `host_id`.
    config_watch_armed_gen: StdMutex<HashMap<String, (u64, ConfigWatcherStatus)>>,
    remote_config_handler: StdMutex<Option<RemoteConfigEventHandler>>,
    shutting_down: AtomicBool,
}

impl HelperManager {
    pub(crate) fn new(ssh_runner: Arc<dyn SshRunner>, streams: StreamHub) -> Self {
        Self::with_timeouts(ssh_runner, streams, HelperManagerTimeouts::default())
    }

    pub(crate) fn with_timeouts(
        ssh_runner: Arc<dyn SshRunner>,
        streams: StreamHub,
        timeouts: HelperManagerTimeouts,
    ) -> Self {
        let remote_ptys = Arc::new(RemotePtyRegistry::with_exit_resync_deadline(
            streams.clone(),
            timeouts.pty_exit_resync_deadline,
        ));
        Self {
            ssh_runner,
            streams,
            timeouts,
            configured_hosts: StdMutex::new(ConfiguredHostsState::default()),
            slots: StdMutex::new(HashMap::new()),
            live_clients: StdMutex::new(HashMap::new()),
            event_tasks: StdMutex::new(HashMap::new()),
            rearm_tasks: StdMutex::new(HashMap::new()),
            remote_watches: StdMutex::new(RemoteWatchRegistry::default()),
            remote_ptys,
            remote_history_queues: StdMutex::new(HashMap::new()),
            config_watch_hosts: StdMutex::new(HashMap::new()),
            config_watch_armed_gen: StdMutex::new(HashMap::new()),
            remote_config_handler: StdMutex::new(None),
            shutting_down: AtomicBool::new(false),
        }
    }

    fn is_host_configured(&self, host_id: &str, cfg: &SshHostConfig) -> bool {
        let guard = self
            .configured_hosts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match guard.hosts.as_ref() {
            Some(map) => map.get(host_id) == Some(cfg),
            None => true,
        }
    }

    fn host_exists_in_configured(&self, host_id: &str) -> bool {
        let guard = self
            .configured_hosts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match guard.hosts.as_ref() {
            Some(map) => map.contains_key(host_id),
            None => true,
        }
    }

    fn capture_host_config_revision(
        &self,
        host_id: &str,
        cfg: Option<&SshHostConfig>,
    ) -> Option<u64> {
        let guard = self
            .configured_hosts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(map) = guard.hosts.as_ref() {
            if !cfg.is_some_and(|c| map.get(host_id) == Some(c)) {
                return None;
            }
        }
        Some(guard.revisions.get(host_id).copied().unwrap_or(0))
    }

    fn is_host_config_revision_current(
        &self,
        host_id: &str,
        cfg: &SshHostConfig,
        expected_rev: u64,
    ) -> bool {
        let guard = self
            .configured_hosts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let current_rev = guard.revisions.get(host_id).copied().unwrap_or(0);
        if current_rev != expected_rev {
            return false;
        }
        match guard.hosts.as_ref() {
            Some(map) => map.get(host_id) == Some(cfg),
            None => true,
        }
    }

    pub(crate) fn set_remote_config_handler(&self, handler: RemoteConfigEventHandler) {
        *self
            .remote_config_handler
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(handler);
    }

    fn emit_remote_config_event(&self, event: RemoteConfigEvent) {
        let handler = self
            .remote_config_handler
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(handler) = handler {
            handler(event);
        }
    }
    fn slot_for(&self, host_id: &str) -> Arc<AsyncMutex<HostHelperSlot>> {
        let mut slots = self
            .slots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(
            slots
                .entry(host_id.to_string())
                .or_insert_with(|| Arc::new(AsyncMutex::new(HostHelperSlot::default()))),
        )
    }

    fn live_client(&self, host_id: &str) -> Option<HelperClient> {
        self.live_clients
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(host_id)
            .cloned()
    }

    async fn active_client_for_gen(
        &self,
        host_id: &str,
        expected_gen: u64,
    ) -> Option<HelperClient> {
        let slot_lock = self.slot_for(host_id);
        let slot = slot_lock.lock().await;
        if slot.generation == expected_gen {
            slot.client.as_ref().filter(|c| !c.is_closed()).cloned()
        } else {
            None
        }
    }

    async fn connect_fresh(
        &self,
        host_id: &str,
        cfg: &SshHostConfig,
    ) -> Result<(HelperClient, RemoteHelperEnvInfo), HelperConnectError> {
        let script = helper_launch_script();
        let stream = tokio::time::timeout(
            self.timeouts.connect,
            self.ssh_runner.spawn_exec_stream(&cfg.alias, &script),
        )
        .await
        .map_err(|_| HelperConnectError::Transport {
            host_id: host_id.to_string(),
            message: format!(
                "timed out after {}ms starting SSH helper exec stream",
                self.timeouts.connect.as_millis()
            ),
        })?
        .map_err(|err| match err {
            FleetError::Ssh(msg) if msg.contains("duplex exec stream not supported") => {
                HelperConnectError::UnsupportedTransport(host_id.to_string())
            }
            other => HelperConnectError::Transport {
                host_id: host_id.to_string(),
                message: other.to_string(),
            },
        })?;

        let (reader, writer, stderr) = stream.into_split();
        let client_config = HelperClientConfig {
            connect_timeout: Some(self.timeouts.connect),
            request_timeout: Some(self.timeouts.rpc),
            ..HelperClientConfig::default()
        };
        let client = HelperClient::connect_with_config(reader, writer, client_config)
            .await
            .map_err(|err| match err {
                HelperClientError::ProtocolMismatch { expected, actual } => {
                    HelperConnectError::ProtocolMismatch {
                        host_id: host_id.to_string(),
                        expected,
                        actual,
                    }
                }
                HelperClientError::Protocol(ProtocolError::UnexpectedEofBeforeReady {
                    banner_preview,
                }) => {
                    let stderr_text = stderr.snapshot();
                    if stderr_text.contains(HELPER_MISSING_MARKER)
                        || banner_preview.contains(HELPER_MISSING_MARKER)
                    {
                        HelperConnectError::NotInstalled(host_id.to_string())
                    } else {
                        HelperConnectError::Transport {
                            host_id: host_id.to_string(),
                            message: if stderr_text.trim().is_empty() {
                                "helper exited before ready marker".to_string()
                            } else {
                                format!("helper exited before ready marker: {}", stderr_text.trim())
                            },
                        }
                    }
                }
                HelperClientError::Timeout { operation, timeout } => {
                    HelperConnectError::Transport {
                        host_id: host_id.to_string(),
                        message: format!(
                            "helper {operation} timed out after {}ms",
                            timeout.as_millis()
                        ),
                    }
                }
                other => HelperConnectError::Transport {
                    host_id: host_id.to_string(),
                    message: other.to_string(),
                },
            })?;

        let hello_resp = match client
            .request_with_timeout(
                pt_host::ControlRequest::Hello {
                    client_protocol_version: HELPER_PROTOCOL_VERSION,
                    config_path_override: cfg.config_path.clone(),
                },
                Some(self.timeouts.connect),
            )
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                client.close();
                return Err(HelperConnectError::Transport {
                    host_id: host_id.to_string(),
                    message: format!("hello handshake failed: {err}"),
                });
            }
        };

        let env_info = match hello_resp {
            ControlResponse::Hello {
                protocol_version,
                pid,
                os,
                arch,
                home_dir,
                config_root,
            } => RemoteHelperEnvInfo {
                protocol_version,
                pid,
                os,
                arch,
                home_dir,
                config_root,
            },
            _ => {
                client.close();
                return Err(HelperConnectError::Transport {
                    host_id: host_id.to_string(),
                    message: "unexpected response to Hello handshake".to_string(),
                });
            }
        };

        Ok((client, env_info))
    }

    /// Install a newly connected client into `slot`, mark any prior remote PTYs for
    /// `host_id` as ended, start its event pump before re-arming watches, and spawn a
    /// background re-arm task for any active remote watches on `host_id`.
    fn activate_client_locked(
        self: &Arc<Self>,
        host_id: &str,
        slot: &mut HostHelperSlot,
        client: HelperClient,
        env_info: Option<RemoteHelperEnvInfo>,
        config: Option<SshHostConfig>,
        abort_previous_task: bool,
    ) -> u64 {
        if slot.generation > 0 {
            self.remote_ptys
                .mark_host_disconnected(host_id, slot.generation);
        }
        slot.generation = slot.generation.wrapping_add(1);
        let generation = slot.generation;
        slot.manual_disconnect = false;
        slot.reconnect_active = false;
        if let Some(cfg) = config {
            slot.last_config = Some(cfg);
        }
        slot.client = Some(client.clone());
        slot.env_info = env_info.clone();
        if let Some(info) = env_info {
            self.emit_remote_config_event(RemoteConfigEvent::EnvInfo {
                host_id: host_id.to_string(),
                env_info: info,
            });
        }

        self.live_clients
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(host_id.to_string(), client.clone());

        // Subscribe to helper events BEFORE re-arming watches or returning the client
        // so no watch, config-watch, or PTY events are missed.
        let events_rx = client.subscribe_events();
        let closed_rx = client.subscribe_closed();
        let weak = Arc::downgrade(self);
        let task_host_id = host_id.to_string();
        let handle = tokio::spawn(run_host_event_pump(
            weak,
            task_host_id,
            generation,
            events_rx,
            closed_rx,
        ));
        let prev_task = self
            .event_tasks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(host_id.to_string(), handle);
        if abort_previous_task {
            if let Some(old) = prev_task {
                old.abort();
            }
        }

        // Abort any stale re-arm task from a previous generation and start a fresh one
        // if this host currently has active FS watches or remote config watching enabled.
        if let Some(old_rearm) = self
            .rearm_tasks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(host_id)
        {
            old_rearm.abort();
        }
        if self.has_active_watches(host_id) || self.has_config_watch(host_id) {
            let mgr = Arc::clone(self);
            let rearm_host = host_id.to_string();
            let rearm_client = client;
            let rearm_cfg = slot.last_config.clone();
            let rearm_handle = tokio::spawn(async move {
                if mgr.has_active_watches(&rearm_host) {
                    mgr.rearm_watches_for_host(&rearm_host, generation, &rearm_client)
                        .await;
                }
                if mgr.has_config_watch(&rearm_host) {
                    let _ = mgr
                        .arm_config_watch_for_host(
                            &rearm_host,
                            &rearm_client,
                            generation,
                            rearm_cfg.as_ref(),
                        )
                        .await;
                }
            });
            self.rearm_tasks
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(host_id.to_string(), rearm_handle);
        }
        generation
    }

    fn spawn_reconnect_loop(
        self: &Arc<Self>,
        host_id: &str,
        generation: u64,
        cfg: SshHostConfig,
    ) {
        let weak = Arc::downgrade(self);
        let task_host_id = host_id.to_string();
        let handle = tokio::spawn(run_host_reconnect_loop(weak, task_host_id, generation, cfg));
        if let Some(old) = self
            .event_tasks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(host_id.to_string(), handle)
        {
            old.abort();
        }
    }

    async fn clear_reconnect_active(&self, host_id: &str, expected_gen: u64) {
        let slot_lock = self.slot_for(host_id);
        let mut slot = slot_lock.lock().await;
        if slot.generation == expected_gen {
            slot.reconnect_active = false;
        }
    }

    async fn handle_permanent_reconnect_error(
        &self,
        host_id: &str,
        expected_gen: u64,
        err: &HelperConnectError,
    ) {
        let slot_lock = self.slot_for(host_id);
        let mut slot = slot_lock.lock().await;
        if slot.generation == expected_gen {
            slot.reconnect_active = false;
            if slot.client.as_ref().is_none_or(HelperClient::is_closed) {
                self.drain_watches_for_host(host_id, &format!("reconnect_failed: {err}"));
            }
        }
    }

    /// Tear down any cached helper in `slot` (closing the client, aborting its event pump
    /// and re-arm tasks, clearing or draining remote watches, and marking remote PTYs
    /// disconnected).
    fn evict_slot_locked(
        &self,
        host_id: &str,
        slot: &mut HostHelperSlot,
        manual: bool,
        drain_watches: bool,
    ) {
        let prev_gen = slot.generation;
        if manual {
            slot.manual_disconnect = true;
        }
        slot.reconnect_active = false;
        slot.generation = slot.generation.wrapping_add(1);
        if let Some(client) = slot.client.take() {
            client.close();
        }
        slot.env_info = None;
        slot.last_config = None;
        self.live_clients
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(host_id);
        if let Some(handle) = self
            .event_tasks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(host_id)
        {
            handle.abort();
        }
        if let Some(handle) = self
            .rearm_tasks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(host_id)
        {
            handle.abort();
        }
        self.config_watch_armed_gen
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(host_id);
        if drain_watches {
            self.config_watch_hosts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(host_id);
            self.drain_watches_for_host(host_id, "host_removed");
        } else {
            self.clear_remote_watch_ids(host_id);
        }
        if prev_gen > 0 {
            self.remote_ptys.mark_host_disconnected(host_id, prev_gen);
        }
    }

    /// Return the active [`HelperClient`] and its connection generation for `host_id`,
    /// lazily spawning `pt-ssh-helper` over `SshRunner::spawn_exec_stream` if needed.
    ///
    /// Always validates `config` before reusing a cached client so removing or modifying a
    /// host configuration immediately disconnects and evicts stale helper connections.
    pub(crate) async fn get_or_connect_with_gen(
        self: &Arc<Self>,
        host_id: &str,
        config: Option<&SshHostConfig>,
    ) -> Result<(HelperClient, u64), HelperConnectError> {
        let slot_lock = self.slot_for(host_id);
        let mut slot = slot_lock.lock().await;

        let Some(cfg) = config.filter(|c| self.is_host_configured(host_id, c)) else {
            // Only evict the slot if the host is genuinely absent/unconfigured; a stale
            // caller holding an outdated SshHostConfig for a modified host must not evict
            // a newer client already connected for the updated configuration.
            let should_evict = config.is_none() || !self.host_exists_in_configured(host_id);
            if should_evict
                && (slot.client.is_some()
                    || slot.last_config.is_some()
                    || slot.reconnect_active
                    || self.has_active_watches(host_id))
            {
                self.evict_slot_locked(host_id, &mut slot, true, true);
            }
            return Err(HelperConnectError::UnconfiguredHost(host_id.to_string()));
        };

        if let Some(existing) = slot.client.as_ref() {
            if !existing.is_closed() && slot.last_config.as_ref() == Some(cfg) {
                return Ok((existing.clone(), slot.generation));
            }
            self.evict_slot_locked(host_id, &mut slot, false, false);
        }

        let (client, env_info) = self.connect_fresh(host_id, cfg).await?;

        // Re-check after the async handshake in case the host was removed or modified
        // while `connect_fresh` was in flight.
        if self.shutting_down.load(Ordering::Acquire) || !self.is_host_configured(host_id, cfg) {
            client.close();
            self.evict_slot_locked(host_id, &mut slot, true, true);
            return Err(HelperConnectError::UnconfiguredHost(host_id.to_string()));
        }

        let generation = self.activate_client_locked(
            host_id,
            &mut slot,
            client.clone(),
            Some(env_info),
            Some(cfg.clone()),
            true,
        );
        Ok((client, generation))
    }

    /// Return the active [`HelperClient`] for `host_id`, lazily spawning `pt-ssh-helper`
    /// over `SshRunner::spawn_exec_stream` if needed.
    pub(crate) async fn get_or_connect(
        self: &Arc<Self>,
        host_id: &str,
        config: Option<&SshHostConfig>,
    ) -> Result<HelperClient, HelperConnectError> {
        self.get_or_connect_with_gen(host_id, config)
            .await
            .map(|(client, _)| client)
    }

    /// Attempt to reconnect a stale slot from the background reconnect loop.
    /// Returns `Ok(true)` if reconnected or superseded by a newer generation/manual disconnect,
    /// `Ok(false)` if no longer needed (e.g. no active watches or host removed), or `Err(err)`
    /// on connect failure.
    fn reconnect_if_stale<'a>(
        self: &'a Arc<Self>,
        host_id: &'a str,
        expected_generation: u64,
        cfg: &'a SshHostConfig,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<bool, HelperConnectError>> + Send + 'a>,
    > {
        Box::pin(async move {
            if self.shutting_down.load(Ordering::Acquire)
                || (!self.has_active_watches(host_id) && !self.has_config_watch(host_id))
                || !self.is_host_configured(host_id, cfg)
            {
                self.clear_reconnect_active(host_id, expected_generation)
                    .await;
                return Ok(false);
            }
            let slot_lock = self.slot_for(host_id);
            let mut slot = slot_lock.lock().await;
            if slot.generation != expected_generation || slot.manual_disconnect {
                return Ok(true);
            }
            if !self.is_host_configured(host_id, cfg)
                || (!self.has_active_watches(host_id) && !self.has_config_watch(host_id))
            {
                slot.reconnect_active = false;
                return Ok(false);
            }
            if let Some(existing) = slot.client.as_ref() {
                if !existing.is_closed() {
                    slot.reconnect_active = false;
                    return Ok(true);
                }
                if slot.generation > 0 {
                    self.remote_ptys
                        .mark_host_disconnected(host_id, slot.generation);
                }
                slot.client = None;
                slot.env_info = None;
                self.live_clients
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(host_id);
            }

            let (client, env_info) = self.connect_fresh(host_id, cfg).await?;

            // Reject stale activation if host was removed or shutdown started mid-connect.
            if self.shutting_down.load(Ordering::Acquire)
                || !self.is_host_configured(host_id, cfg)
                || (!self.has_active_watches(host_id) && !self.has_config_watch(host_id))
            {
                client.close();
                slot.reconnect_active = false;
                return Ok(false);
            }

            self.activate_client_locked(
                host_id,
                &mut slot,
                client,
                Some(env_info),
                Some(cfg.clone()),
                false,
            );
            Ok(true)
        })
    }

    /// Proactively disconnect and evict any cached helper whose host alias was removed or
    /// whose [`SshHostConfig`] changed. For removed hosts, also drains and closes all
    /// active remote watches so no automatic reconnect attempts can occur. Increments
    /// per-host config revisions and invalidates queued remote prompt history appends for
    /// removed or modified hosts.
    pub(crate) async fn sync_configured_hosts(&self, configured: &[SshHostConfig]) {
        let mut new_map = HashMap::with_capacity(configured.len());
        for cfg in configured {
            new_map.insert(format!("ssh:{}", cfg.alias), cfg.clone());
        }

        let mut host_ids: HashSet<String> = {
            let mut ids: HashSet<String> = self
                .slots
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .keys()
                .cloned()
                .collect();
            ids.extend(
                self.remote_watches
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .by_local_id
                    .values()
                    .map(|e| e.host_id.clone()),
            );
            ids.extend(
                self.config_watch_hosts
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .keys()
                    .cloned(),
            );
            ids.extend(
                self.remote_history_queues
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .keys()
                    .map(|(h, _)| h.clone()),
            );
            ids
        };

        let invalidated_hosts: HashSet<String> = {
            let mut state = self
                .configured_hosts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let mut invalidated = HashSet::new();
            match state.hosts.as_ref() {
                Some(old_map) => {
                    for host_id in old_map.keys().chain(new_map.keys()) {
                        if old_map.get(host_id) != new_map.get(host_id) {
                            invalidated.insert(host_id.clone());
                        }
                    }
                    for host_id in &host_ids {
                        if !new_map.contains_key(host_id) {
                            invalidated.insert(host_id.clone());
                        }
                    }
                }
                None => {
                    for host_id in &host_ids {
                        if !new_map.contains_key(host_id) {
                            invalidated.insert(host_id.clone());
                        }
                    }
                }
            }
            for host_id in &invalidated {
                let rev = state.revisions.entry(host_id.clone()).or_insert(0);
                *rev = rev.wrapping_add(1);
            }
            state.hosts = Some(new_map);
            invalidated
        };

        if !invalidated_hosts.is_empty() {
            self.remote_history_queues
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .retain(|(h, _), _| !invalidated_hosts.contains(h));
        }

        host_ids.extend(invalidated_hosts.iter().cloned());

        for host_id in host_ids {
            let matching_cfg = host_id
                .strip_prefix("ssh:")
                .and_then(|alias| configured.iter().find(|h| h.alias == alias));
            let slot_lock = self.slot_for(&host_id);
            let mut slot = slot_lock.lock().await;
            match matching_cfg {
                None => {
                    self.config_watch_hosts
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .remove(&host_id);
                    self.evict_slot_locked(&host_id, &mut slot, true, true);
                }
                Some(cfg) => {
                    if slot.last_config.as_ref() != Some(cfg)
                        && (slot.client.is_some()
                            || slot.last_config.is_some()
                            || slot.reconnect_active)
                    {
                        {
                            let mut state = self
                                .configured_hosts
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            let rev = state.revisions.entry(host_id.clone()).or_insert(0);
                            *rev = rev.wrapping_add(1);
                        }
                        self.remote_history_queues
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .retain(|(h, _), _| h != &host_id);
                        self.evict_slot_locked(&host_id, &mut slot, true, false);
                    }
                }
            }
        }
    }

    /// Return the cached [`RemoteHelperEnvInfo`] for `host_id`, if connected.
    #[allow(dead_code)]
    pub(crate) async fn env_info(&self, host_id: &str) -> Option<RemoteHelperEnvInfo> {
        let slot_lock = self.slot_for(host_id);
        let slot = slot_lock.lock().await;
        if slot.client.as_ref().is_some_and(|c| !c.is_closed()) {
            slot.env_info.clone()
        } else {
            None
        }
    }

    /// Register an already-connected [`HelperClient`] for `host_id` (used after one-click
    /// install/update in H4 or in tests). Re-arms any active remote watches for `host_id`
    /// and marks any prior remote PTYs as ended.
    #[allow(dead_code)]
    pub(crate) async fn register_client(
        self: &Arc<Self>,
        host_id: &str,
        client: HelperClient,
        env_info: Option<RemoteHelperEnvInfo>,
        config: Option<SshHostConfig>,
    ) {
        let slot_lock = self.slot_for(host_id);
        let mut slot = slot_lock.lock().await;
        if let Some(prev) = slot.client.take() {
            prev.close();
        }
        self.activate_client_locked(host_id, &mut slot, client, env_info, config, true);
    }

    /// Close and clear any cached helper connection for `host_id`, marking all prior
    /// remote PTYs for that host as ended and clearing remote watch IDs.
    #[allow(dead_code)]
    pub(crate) async fn disconnect(&self, host_id: &str) {
        let slot_lock = self.slot_for(host_id);
        let mut slot = slot_lock.lock().await;
        self.evict_slot_locked(host_id, &mut slot, true, false);
    }

    /// Synchronously tear down all helper connections, background event tasks, re-arm tasks,
    /// remote watch streams, and remote PTY streams (called from `Core::drop`).
    pub(crate) fn shutdown_all(&self) {
        self.shutting_down.store(true, Ordering::Release);
        let _ = self.remote_ptys.close_all_local_streams();

        let streams_to_close: Vec<String> = {
            let mut reg = self
                .remote_watches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            reg.by_remote_id.clear();
            reg.by_local_id
                .drain()
                .map(|(_, entry)| entry.stream_name)
                .collect()
        };
        for stream_name in streams_to_close {
            self.streams.close(&stream_name, Some("unwatched".into()));
        }

        let tasks: Vec<JoinHandle<()>> = {
            let mut guard = self
                .event_tasks
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.drain().map(|(_, h)| h).collect()
        };
        for handle in tasks {
            handle.abort();
        }

        self.remote_history_queues
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
        self.config_watch_hosts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
        self.config_watch_armed_gen
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();

        let rearm_tasks: Vec<JoinHandle<()>> = {
            let mut guard = self
                .rearm_tasks
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.drain().map(|(_, h)| h).collect()
        };
        for handle in rearm_tasks {
            handle.abort();
        }
        let clients: Vec<HelperClient> = {
            let mut guard = self
                .live_clients
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.drain().map(|(_, c)| c).collect()
        };
        for client in clients {
            client.close();
        }
    }

    // ========================================================================
    // Remote Integrated Terminal (PTY) Operations (H7)
    // ========================================================================

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn pty_create(
        self: &Arc<Self>,
        host_id: &str,
        config: Option<&SshHostConfig>,
        session_key: &str,
        project_root: &str,
        cwd: Option<&str>,
        cols: Option<u16>,
        rows: Option<u16>,
    ) -> Result<TerminalInfo, PtyError> {
        if self.remote_ptys.is_session_archived(session_key) {
            return Err(PtyError::SessionArchived(session_key.to_string()));
        }
        let (client, conn_gen) = self
            .get_or_connect_with_gen(host_id, config)
            .await
            .map_err(HelperConnectError::into_pty_error)?;

        let pending_spawn = self.remote_ptys.begin_spawn(host_id, conn_gen);

        let resp = client
            .request(ControlRequest::PtySpawn {
                session_key: session_key.to_string(),
                project_root: project_root.to_string(),
                cwd: cwd.map(str::to_string),
                cols,
                rows,
            })
            .await
            .map_err(|err| helper_client_error_to_pty(err, None))?;

        let (terminal, pid): (TerminalInfo, Option<u32>) = match resp {
            ControlResponse::PtySpawned { terminal, pid } => (terminal.into(), pid),
            _ => {
                return Err(PtyError::Io(
                    "unexpected helper response to PtySpawn".to_string(),
                ));
            }
        };

        let tid = terminal.terminal_id.clone();
        match self.remote_ptys.register_terminal(
            host_id,
            conn_gen,
            session_key,
            terminal,
            pid,
            pending_spawn.start_lag_gen(),
        ) {
            Ok((info, needs_resync)) => {
                if needs_resync {
                    self.spawn_remote_pty_resync(host_id, conn_gen, &tid);
                }
                Ok(info)
            }
            Err(err) => {
                // Session was archived concurrently while PtySpawn was in flight: record a
                // tombstone so late events cannot resurrect it and close on helper.
                self.remote_ptys
                    .record_closed_tombstone(host_id, conn_gen, &tid);
                let _ = tokio::time::timeout(
                    self.timeouts.pty_close,
                    client.request(ControlRequest::PtyClose { terminal_id: tid }),
                )
                .await;
                Err(err)
            }
        }
    }

    pub(crate) fn has_remote_pty(&self, terminal_id: &str) -> bool {
        self.remote_ptys.has_terminal(terminal_id)
    }

    pub(crate) fn remote_pty_pid(&self, terminal_id: &str) -> Option<u32> {
        self.remote_ptys.pid(terminal_id)
    }

    pub(crate) fn remote_pty_list(&self, session_key: &str) -> Vec<TerminalInfo> {
        self.remote_ptys.list(session_key)
    }

    pub(crate) fn remote_pty_attach(
        &self,
        terminal_id: &str,
    ) -> Result<TerminalAttachResponse, PtyError> {
        self.remote_ptys.attach(terminal_id)
    }

    pub(crate) async fn remote_pty_write(
        &self,
        terminal_id: &str,
        data_base64: String,
    ) -> Result<(), PtyError> {
        let (host_id, conn_gen) = self.remote_ptys.target_for_io(terminal_id)?;
        let Some(client) = self.active_client_for_gen(&host_id, conn_gen).await else {
            self.remote_ptys.mark_host_disconnected(&host_id, conn_gen);
            return Err(PtyError::TerminalClosed(terminal_id.to_string()));
        };
        let resp = client
            .request(ControlRequest::PtyWrite {
                terminal_id: terminal_id.to_string(),
                data_base64,
            })
            .await
            .map_err(|err| {
                if matches!(err, HelperClientError::Disconnected) {
                    self.remote_ptys.mark_host_disconnected(&host_id, conn_gen);
                }
                helper_client_error_to_pty(err, Some(terminal_id))
            })?;
        match resp {
            ControlResponse::Ok => Ok(()),
            _ => Err(PtyError::Io(
                "unexpected helper response to PtyWrite".to_string(),
            )),
        }
    }

    pub(crate) async fn remote_pty_resize(
        &self,
        terminal_id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(), PtyError> {
        if cols == 0 || rows == 0 {
            return Err(PtyError::InvalidArgument(
                "cols and rows must be > 0".to_string(),
            ));
        }
        let (host_id, conn_gen) = self.remote_ptys.target_for_io(terminal_id)?;
        let Some(client) = self.active_client_for_gen(&host_id, conn_gen).await else {
            self.remote_ptys.mark_host_disconnected(&host_id, conn_gen);
            return Err(PtyError::TerminalClosed(terminal_id.to_string()));
        };
        let resp = client
            .request(ControlRequest::PtyResize {
                terminal_id: terminal_id.to_string(),
                cols,
                rows,
            })
            .await
            .map_err(|err| {
                if matches!(err, HelperClientError::Disconnected) {
                    self.remote_ptys.mark_host_disconnected(&host_id, conn_gen);
                }
                helper_client_error_to_pty(err, Some(terminal_id))
            })?;
        match resp {
            ControlResponse::Ok => {
                self.remote_ptys.update_size(terminal_id, cols, rows);
                Ok(())
            }
            _ => Err(PtyError::Io(
                "unexpected helper response to PtyResize".to_string(),
            )),
        }
    }

    pub(crate) async fn remote_pty_close(&self, terminal_id: &str) -> Result<(), PtyError> {
        struct CloseGuard<'a> {
            registry: &'a RemotePtyRegistry,
            terminal_id: &'a str,
            conn_gen: u64,
            armed: bool,
        }
        impl Drop for CloseGuard<'_> {
            fn drop(&mut self) {
                if self.armed {
                    self.registry.abort_close(self.terminal_id, self.conn_gen);
                }
            }
        }

        let (host_id, conn_gen) = self.remote_ptys.begin_close(terminal_id)?;
        let mut guard = CloseGuard {
            registry: &self.remote_ptys,
            terminal_id,
            conn_gen,
            armed: true,
        };
        let Some(client) = self.active_client_for_gen(&host_id, conn_gen).await else {
            guard.armed = false;
            self.remote_ptys
                .complete_close(terminal_id, conn_gen, "closed");
            return Ok(());
        };
        let deadline = tokio::time::Instant::now() + self.timeouts.pty_close;
        let res = tokio::time::timeout_at(deadline, async {
            let in_flight = client
                .start_request(ControlRequest::PtyClose {
                    terminal_id: terminal_id.to_string(),
                })
                .await?;
            in_flight.wait().await
        })
        .await;

        match res {
            Ok(Ok(ControlResponse::Ok)) => {
                guard.armed = false;
                self.remote_ptys
                    .complete_close(terminal_id, conn_gen, "closed");
                Ok(())
            }
            Ok(Ok(_)) => Err(PtyError::Io(
                "unexpected helper response to PtyClose".to_string(),
            )),
            Ok(Err(err)) => match err {
                HelperClientError::Disconnected => {
                    guard.armed = false;
                    self.remote_ptys.mark_host_disconnected(&host_id, conn_gen);
                    self.remote_ptys
                        .complete_close(terminal_id, conn_gen, "closed");
                    Ok(())
                }
                HelperClientError::Remote(HelperWireError::PtyNotFound { .. })
                | HelperClientError::Remote(HelperWireError::PtyClosed { .. }) => {
                    guard.armed = false;
                    self.remote_ptys
                        .complete_close(terminal_id, conn_gen, "closed");
                    Ok(())
                }
                other => Err(helper_client_error_to_pty(other, Some(terminal_id))),
            },
            Err(_) => Err(PtyError::Io(format!(
                "timed out waiting for SSH helper to close terminal {terminal_id} after {}ms",
                self.timeouts.pty_close.as_millis()
            ))),
        }
    }

    fn spawn_remote_pty_resync(
        self: &Arc<Self>,
        host_id: &str,
        connection_gen: u64,
        terminal_id: &str,
    ) {
        let weak = Arc::downgrade(self);
        let host_id = host_id.to_string();
        let terminal_id = terminal_id.to_string();
        tokio::spawn(async move {
            resync_remote_pty(weak, host_id, connection_gen, terminal_id).await;
        });
    }

    fn handle_remote_pty_exit(
        self: &Arc<Self>,
        host_id: &str,
        connection_gen: u64,
        terminal_id: &str,
        exit_code: Option<i32>,
    ) {
        if let Some(deadline) =
            self.remote_ptys
                .on_pty_exit(host_id, connection_gen, terminal_id, exit_code)
        {
            self.spawn_deferred_exit_timer(host_id, connection_gen, terminal_id, deadline);
        }
    }

    fn spawn_deferred_exit_timer(
        self: &Arc<Self>,
        host_id: &str,
        connection_gen: u64,
        terminal_id: &str,
        deadline: tokio::time::Instant,
    ) {
        let weak = Arc::downgrade(self);
        let host_id = host_id.to_string();
        let terminal_id = terminal_id.to_string();
        tokio::spawn(async move {
            tokio::time::sleep_until(deadline).await;
            if let Some(manager) = weak.upgrade() {
                manager.remote_ptys.flush_deferred_exit_if_expired(
                    &host_id,
                    connection_gen,
                    &terminal_id,
                    deadline,
                );
            }
        });
    }

    pub(crate) fn fence_archive_session(
        self: &Arc<Self>,
        session_key: &str,
    ) -> ArchivedRemotePtys {
        let entries = self.remote_ptys.fence_archive_session(session_key);
        ArchivedRemotePtys {
            helpers: Arc::clone(self),
            streams: self.streams.clone(),
            entries,
        }
    }

    pub(crate) fn unarchive_session(&self, session_key: &str) {
        self.remote_ptys.unarchive_session(session_key);
    }

    pub(crate) fn close_all_remote_ptys(&self) -> usize {
        let closed = self.remote_ptys.close_all_local_streams();
        let count = closed.len();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let slots: Vec<Arc<AsyncMutex<HostHelperSlot>>> = self
                .slots
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .values()
                .cloned()
                .collect();
            for entry in closed {
                let slots_clone = slots.clone();
                handle.spawn(async move {
                    for slot_lock in slots_clone {
                        let client = {
                            let slot = slot_lock.lock().await;
                            if slot.generation == entry.connection_gen {
                                slot.client.as_ref().filter(|c| !c.is_closed()).cloned()
                            } else {
                                None
                            }
                        };
                        if let Some(client) = client {
                            let _ = tokio::time::timeout(
                                REMOTE_PTY_CLOSE_TIMEOUT,
                                client.request(ControlRequest::PtyClose {
                                    terminal_id: entry.terminal_id.clone(),
                                }),
                            )
                            .await;
                            break;
                        }
                    }
                });
            }
        }
        count
    }

    // ========================================================================
    // Remote Prompt History (H10)
    // ========================================================================

    /// Read shared per-project prompt history on an SSH host via `pt-ssh-helper`.
    pub(crate) async fn prompt_history_read(
        self: &Arc<Self>,
        host_id: &str,
        config: Option<&SshHostConfig>,
        project_path: &str,
    ) -> Result<PromptHistoryResponse, RpcError> {
        let client = self
            .get_or_connect(host_id, config)
            .await
            .map_err(|err| err.into_prompt_history_rpc_error())?;

        match client
            .request(ControlRequest::PromptHistoryRead {
                project_path: project_path.to_string(),
                config_path_override: None,
            })
            .await
            .map_err(|err| helper_client_err_to_prompt_history_rpc_err(host_id, err))?
        {
            ControlResponse::PromptHistoryRead(resp) => Ok(resp),
            _ => Err(RpcError {
                code: "internal_error".to_string(),
                message: "unexpected response to PromptHistoryRead".to_string(),
                http_status: None,
                retryable: Some(false),
                raw: None,
            }),
        }
    }

    /// Append a prompt entry on an SSH host via `pt-ssh-helper` with an idempotency `entry_id`.
    /// Never blindly retries an in-flight append after disconnect.
    pub(crate) async fn prompt_history_append(
        self: &Arc<Self>,
        host_id: &str,
        config: Option<&SshHostConfig>,
        project_path: &str,
        prompt: &str,
        entry_id: Option<String>,
    ) -> Result<AppendPromptHistoryResponse, RpcError> {
        let client = self
            .get_or_connect(host_id, config)
            .await
            .map_err(|err| err.into_prompt_history_rpc_error())?;

        let entry_id = entry_id
            .filter(|id| !id.trim().is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        match client
            .request(ControlRequest::PromptHistoryAppend {
                project_path: project_path.to_string(),
                prompt: prompt.to_string(),
                entry_id: Some(entry_id),
                config_path_override: None,
            })
            .await
            .map_err(|err| helper_client_err_to_prompt_history_rpc_err(host_id, err))?
        {
            ControlResponse::PromptHistoryAppend(resp) => Ok(resp),
            _ => Err(RpcError {
                code: "internal_error".to_string(),
                message: "unexpected response to PromptHistoryAppend".to_string(),
                http_status: None,
                retryable: Some(false),
                raw: None,
            }),
        }
    }

    /// Connect (or reuse) a helper client only if `host_id` is still at `expected_rev`
    /// with `cfg`, returning `Ok(None)` without connecting or evicting any newer client
    /// when the host was removed or its configuration changed.
    async fn get_or_connect_for_revision(
        self: &Arc<Self>,
        host_id: &str,
        config: Option<&SshHostConfig>,
        expected_rev: u64,
    ) -> Result<Option<HelperClient>, HelperConnectError> {
        let slot_lock = self.slot_for(host_id);
        let mut slot = slot_lock.lock().await;

        let Some(cfg) = config else {
            return Ok(None);
        };
        if self.shutting_down.load(Ordering::Acquire)
            || !self.is_host_config_revision_current(host_id, cfg, expected_rev)
        {
            return Ok(None);
        }

        if let Some(existing) = slot.client.as_ref() {
            if !existing.is_closed() && slot.last_config.as_ref() == Some(cfg) {
                return Ok(Some(existing.clone()));
            }
            self.evict_slot_locked(host_id, &mut slot, false, false);
        }

        let (client, env_info) = self.connect_fresh(host_id, cfg).await?;

        // Re-check revision after the async handshake so a host removed or modified
        // mid-connect never activates a stale client or evicts a replacement host.
        if self.shutting_down.load(Ordering::Acquire)
            || !self.is_host_config_revision_current(host_id, cfg, expected_rev)
        {
            client.close();
            return Ok(None);
        }

        self.activate_client_locked(
            host_id,
            &mut slot,
            client.clone(),
            Some(env_info),
            Some(cfg.clone()),
            true,
        );
        Ok(Some(client))
    }

    async fn prompt_history_append_for_revision(
        self: &Arc<Self>,
        host_id: &str,
        config: Option<&SshHostConfig>,
        expected_rev: u64,
        project_path: &str,
        prompt: &str,
        entry_id: String,
    ) -> Result<Option<AppendPromptHistoryResponse>, RpcError> {
        let Some(cfg) = config else {
            return Ok(None);
        };
        let Some(client) = self
            .get_or_connect_for_revision(host_id, Some(cfg), expected_rev)
            .await
            .map_err(|err| err.into_prompt_history_rpc_error())?
        else {
            return Ok(None);
        };

        if self.shutting_down.load(Ordering::Acquire)
            || !self.is_host_config_revision_current(host_id, cfg, expected_rev)
        {
            return Ok(None);
        }

        match client
            .request(ControlRequest::PromptHistoryAppend {
                project_path: project_path.to_string(),
                prompt: prompt.to_string(),
                entry_id: Some(entry_id),
                config_path_override: None,
            })
            .await
            .map_err(|err| helper_client_err_to_prompt_history_rpc_err(host_id, err))?
        {
            ControlResponse::PromptHistoryAppend(resp) => Ok(Some(resp)),
            _ => Err(RpcError {
                code: "internal_error".to_string(),
                message: "unexpected response to PromptHistoryAppend".to_string(),
                http_status: None,
                retryable: Some(false),
                raw: None,
            }),
        }
    }

    /// Fire-and-forget accepted prompt recording for an SSH host, serialized FIFO per
    /// `(host_id, project_path)`. Skips silently when the helper is unavailable so chat
    /// and `send_prompt` / `create_session` are never blocked or broken.
    pub(crate) fn record_accepted_remote(
        self: &Arc<Self>,
        host_id: String,
        config: Option<SshHostConfig>,
        project_path: String,
        prompt: String,
    ) {
        if self.shutting_down.load(Ordering::Acquire)
            || prompt.trim().is_empty()
            || project_path.trim().is_empty()
        {
            return;
        }
        let Some(config_rev) = self.capture_host_config_revision(&host_id, config.as_ref()) else {
            return;
        };
        let task = RemoteHistoryTask {
            config,
            config_rev,
            prompt,
            entry_id: Uuid::new_v4().to_string(),
        };
        let key = (host_id.clone(), project_path.clone());
        let sender = {
            let mut queues = self
                .remote_history_queues
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(existing) = queues.get(&key).filter(|tx| !tx.is_closed()).cloned() {
                existing
            } else {
                let (tx, mut rx) =
                    mpsc::channel::<RemoteHistoryTask>(MAX_PENDING_REMOTE_PROMPTS_PER_PROJECT);
                queues.insert(key.clone(), tx.clone());
                let weak = Arc::downgrade(self);
                let task_host_id = host_id;
                let task_project = project_path;
                tokio::spawn(async move {
                    while let Some(item) = rx.recv().await {
                        let Some(manager) = weak.upgrade() else {
                            return;
                        };
                        if manager.shutting_down.load(Ordering::Acquire) {
                            return;
                        }
                        match manager
                            .prompt_history_append_for_revision(
                                &task_host_id,
                                item.config.as_ref(),
                                item.config_rev,
                                &task_project,
                                &item.prompt,
                                item.entry_id,
                            )
                            .await
                        {
                            Ok(Some(resp)) => {
                                if let Some(notice) = resp.notice {
                                    eprintln!(
                                        "warning: could not record accepted prompt in remote history for {task_host_id}:{task_project}: {notice}"
                                    );
                                }
                            }
                            Ok(None) => {
                                // Host was removed or its config changed while queued: drop silently.
                            }
                            Err(err) if err.code == "unsupported_remote" => {
                                // Agentless host without helper: degrade silently without breaking chat.
                            }
                            Err(err) => {
                                eprintln!(
                                    "warning: could not record accepted prompt in remote history for {task_host_id}:{task_project}: {}",
                                    err.message
                                );
                            }
                        }
                    }
                });
                tx
            }
        };

        if sender.try_send(task).is_err() {
            eprintln!(
                "warning: remote prompt history queue full for {}:{}, skipping accepted prompt",
                key.0, key.1
            );
        }
    }

    // ========================================================================
    // Remote File Watching (H6)
    // ========================================================================

    /// Start a remote filesystem watch on `host_id` through its SSH helper,
    /// returning a stable local `watch_id` and `stream_name` backed by `StreamHub`.
    ///
    /// Serializes watch publication with slot teardown/generation changes so a helper
    /// that disconnects right as `FsWatchStart` returns never strands a dead watch,
    /// and a host removed while `FsWatchStart` is in flight is rejected cleanly.
    pub(crate) async fn watch_start(
        self: &Arc<Self>,
        host_id: &str,
        config: Option<&SshHostConfig>,
        root: &str,
        paths: &[String],
    ) -> Result<FsWatchResponse, WatcherError> {
        let Some(cfg) = config.filter(|c| self.is_host_configured(host_id, c)) else {
            let slot_lock = self.slot_for(host_id);
            let mut slot = slot_lock.lock().await;
            if slot.client.is_some()
                || slot.last_config.is_some()
                || slot.reconnect_active
                || self.has_active_watches(host_id)
            {
                self.evict_slot_locked(host_id, &mut slot, true, true);
            }
            return Err(
                HelperConnectError::UnconfiguredHost(host_id.to_string()).into_watcher_error(),
            );
        };

        for attempt in 0..2 {
            let (client, conn_gen) = self
                .get_or_connect_with_gen(host_id, Some(cfg))
                .await
                .map_err(|err| err.into_watcher_error())?;

            let remote_resp = match client
                .request(ControlRequest::FsWatchStart {
                    root: root.to_string(),
                    paths: paths.to_vec(),
                })
                .await
                .map_err(helper_client_err_to_watcher_err)?
            {
                ControlResponse::FsWatch(resp) => resp,
                _ => {
                    return Err(WatcherError::Notify(
                        "unexpected response to FsWatchStart".to_string(),
                    ));
                }
            };

            let slot_lock = self.slot_for(host_id);
            let mut slot = slot_lock.lock().await;

            // Reject if host was removed or its config changed while FsWatchStart was in flight.
            if self.shutting_down.load(Ordering::Acquire)
                || !self.is_host_configured(host_id, cfg)
                || slot.last_config.as_ref() != Some(cfg)
            {
                drop(slot);
                if !client.is_closed() {
                    let _ = client
                        .request(ControlRequest::FsWatchStop {
                            watch_id: remote_resp.watch_id,
                        })
                        .await;
                }
                return Err(
                    HelperConnectError::UnconfiguredHost(host_id.to_string()).into_watcher_error(),
                );
            }

            if slot.manual_disconnect {
                drop(slot);
                if !client.is_closed() {
                    let _ = client
                        .request(ControlRequest::FsWatchStop {
                            watch_id: remote_resp.watch_id,
                        })
                        .await;
                }
                return Err(WatcherError::Io(std::io::Error::other(
                    "SSH helper disconnected while starting watch",
                )));
            }

            // If another caller replaced the slot with a newer generation while
            // FsWatchStart was in flight, clean up the stale watch and retry once.
            if slot.generation != conn_gen {
                drop(slot);
                if !client.is_closed() {
                    let _ = client
                        .request(ControlRequest::FsWatchStop {
                            watch_id: remote_resp.watch_id,
                        })
                        .await;
                }
                if attempt == 0 {
                    continue;
                }
                return Err(WatcherError::Io(std::io::Error::other(
                    "SSH helper connection replaced while starting watch",
                )));
            }

            let watch_id = format!("watch-{}", Uuid::new_v4().simple());
            let stream_name = format!("fs_watch:{watch_id}");
            let client_still_live =
                slot.client.as_ref().is_some_and(|c| !c.is_closed()) && !client.is_closed();

            {
                let mut reg = self
                    .remote_watches
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let (remote_watch_id, remote_gen) = if client_still_live {
                    reg.by_remote_id.insert(
                        (host_id.to_string(), remote_resp.watch_id.clone()),
                        watch_id.clone(),
                    );
                    (Some(remote_resp.watch_id), Some(conn_gen))
                } else {
                    (None, None)
                };
                reg.by_local_id.insert(
                    watch_id.clone(),
                    RemoteWatchEntry {
                        host_id: host_id.to_string(),
                        root: root.to_string(),
                        paths: paths.to_vec(),
                        stream_name: stream_name.clone(),
                        remote_watch_id,
                        remote_gen,
                        op_lock: Arc::new(AsyncMutex::new(())),
                    },
                );
            }

            // If the event pump already processed closure (cleared `slot.client`) and
            // exited before we registered this watch, start the reconnect loop now
            // while holding `slot_lock` so the watch is never stranded dead.
            if slot.client.is_none()
                && !slot.reconnect_active
                && !self.shutting_down.load(Ordering::Acquire)
            {
                slot.reconnect_active = true;
                self.spawn_reconnect_loop(host_id, conn_gen, cfg.clone());
            }

            return Ok(FsWatchResponse {
                watch_id,
                stream_name,
            });
        }

        Err(WatcherError::Io(std::io::Error::other(
            "SSH helper connection replaced while starting watch",
        )))
    }

    /// Return the remote `host_id` owning `watch_id`, if it is a tracked remote watch.
    pub(crate) fn remote_watch_host(&self, watch_id: &str) -> Option<String> {
        self.remote_watches
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .by_local_id
            .get(watch_id)
            .map(|e| e.host_id.clone())
    }

    /// Update the watched path scope for an active remote watch.
    ///
    /// Serialized per local watch via `op_lock` so concurrent recovery updates cannot
    /// race and leak remote watchers, and `entry.paths` is only committed after helper
    /// acknowledgment so rejected updates never poison subsequent reconnects.
    pub(crate) async fn watch_update(
        self: &Arc<Self>,
        watch_id: &str,
        config: Option<&SshHostConfig>,
        paths: &[String],
    ) -> Result<(), WatcherError> {
        let op_lock = {
            let reg = self
                .remote_watches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(entry) = reg.by_local_id.get(watch_id) else {
                return Err(WatcherError::WatchNotFound(watch_id.to_string()));
            };
            Arc::clone(&entry.op_lock)
        };

        let _op_guard = op_lock.lock().await;

        let (host_id, root, stream_name) = {
            let reg = self
                .remote_watches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(entry) = reg.by_local_id.get(watch_id) else {
                return Err(WatcherError::WatchNotFound(watch_id.to_string()));
            };
            (
                entry.host_id.clone(),
                entry.root.clone(),
                entry.stream_name.clone(),
            )
        };

        let (client, conn_gen) = self
            .get_or_connect_with_gen(&host_id, config)
            .await
            .map_err(|err| err.into_watcher_error())?;

        let current_remote_id = {
            let reg = self
                .remote_watches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match reg.by_local_id.get(watch_id) {
                Some(entry) if entry.remote_gen == Some(conn_gen) => {
                    entry.remote_watch_id.clone()
                }
                Some(_) => None,
                None => return Err(WatcherError::WatchNotFound(watch_id.to_string())),
            }
        };

        if let Some(rid) = current_remote_id {
            match client
                .request(ControlRequest::FsWatchUpdate {
                    watch_id: rid.clone(),
                    paths: paths.to_vec(),
                })
                .await
            {
                Ok(ControlResponse::Ok) => {
                    let mut reg = self
                        .remote_watches
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if let Some(entry) = reg.by_local_id.get_mut(watch_id) {
                        entry.paths = paths.to_vec();
                        return Ok(());
                    }
                    return Err(WatcherError::WatchNotFound(watch_id.to_string()));
                }
                Ok(_) => {
                    return Err(WatcherError::Notify(
                        "unexpected response to FsWatchUpdate".to_string(),
                    ));
                }
                Err(HelperClientError::Remote(HelperWireError::WatchNotFound { .. })) => {
                    // Clear stale remote ID and fall through to re-start the watch on the helper.
                    let mut reg_guard = self
                        .remote_watches
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    let reg = &mut *reg_guard;
                    if let Some(entry) = reg.by_local_id.get_mut(watch_id) {
                        if entry.remote_watch_id.as_deref() == Some(rid.as_str()) {
                            entry.remote_watch_id = None;
                            entry.remote_gen = None;
                        }
                    }
                    reg.by_remote_id.remove(&(host_id.clone(), rid));
                }
                Err(err) => return Err(helper_client_err_to_watcher_err(err)),
            }
        }

        let remote_resp = match client
            .request(ControlRequest::FsWatchStart {
                root,
                paths: paths.to_vec(),
            })
            .await
            .map_err(helper_client_err_to_watcher_err)?
        {
            ControlResponse::FsWatch(resp) => resp,
            _ => {
                return Err(WatcherError::Notify(
                    "unexpected response to FsWatchStart".to_string(),
                ));
            }
        };

        let slot_lock = self.slot_for(&host_id);
        let mut slot = slot_lock.lock().await;
        let same_live_gen = slot.generation == conn_gen
            && !slot.manual_disconnect
            && slot.client.as_ref().is_some_and(|c| !c.is_closed())
            && !client.is_closed();

        let (still_present, stop_orphan) = {
            let mut reg_guard = self
                .remote_watches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let reg = &mut *reg_guard;
            if let Some(entry) = reg.by_local_id.get_mut(watch_id) {
                entry.paths = paths.to_vec();
                if same_live_gen {
                    if let Some(old_rid) =
                        entry.remote_watch_id.replace(remote_resp.watch_id.clone())
                    {
                        reg.by_remote_id.remove(&(host_id.clone(), old_rid));
                    }
                    entry.remote_gen = Some(conn_gen);
                    reg.by_remote_id.insert(
                        (host_id.clone(), remote_resp.watch_id.clone()),
                        watch_id.to_string(),
                    );
                    (true, false)
                } else {
                    if let Some(old_rid) = entry.remote_watch_id.take() {
                        reg.by_remote_id.remove(&(host_id.clone(), old_rid));
                    }
                    entry.remote_gen = None;
                    (true, !client.is_closed())
                }
            } else {
                (false, !client.is_closed())
            }
        };

        if still_present
            && !same_live_gen
            && slot.generation == conn_gen
            && slot.client.is_none()
            && !slot.manual_disconnect
            && !slot.reconnect_active
            && !self.shutting_down.load(Ordering::Acquire)
        {
            if let Some(cfg) = slot
                .last_config
                .clone()
                .filter(|c| self.is_host_configured(&host_id, c))
            {
                slot.reconnect_active = true;
                self.spawn_reconnect_loop(&host_id, conn_gen, cfg);
            }
        }
        drop(slot);

        if stop_orphan {
            let _ = client
                .request(ControlRequest::FsWatchStop {
                    watch_id: remote_resp.watch_id,
                })
                .await;
        }

        if still_present {
            if same_live_gen {
                self.push_rescan(&stream_name);
            }
            Ok(())
        } else {
            Err(WatcherError::WatchNotFound(watch_id.to_string()))
        }
    }

    /// Stop a tracked remote watch, close its local `StreamHub` stream, and tell
    /// the remote helper to drop the OS watch if currently connected.
    pub(crate) async fn watch_stop(&self, watch_id: &str) -> Result<(), WatcherError> {
        let entry = {
            let mut reg = self
                .remote_watches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(entry) = reg.by_local_id.remove(watch_id) else {
                return Err(WatcherError::WatchNotFound(watch_id.to_string()));
            };
            if let Some(ref rid) = entry.remote_watch_id {
                reg.by_remote_id.remove(&(entry.host_id.clone(), rid.clone()));
            }
            entry
        };

        self.streams
            .close(&entry.stream_name, Some("unwatched".into()));

        if let (Some(rid), Some(client)) = (entry.remote_watch_id, self.live_client(&entry.host_id))
        {
            if !client.is_closed() {
                let _ = client
                    .request(ControlRequest::FsWatchStop { watch_id: rid })
                    .await;
            }
        }

        Ok(())
    }

    // ------------------------------------------------------------------------
    // Remote Scratch Scanning, Artifact Subassets & Export (H8)
    // ------------------------------------------------------------------------

    /// Scan a remote session's `scratch/` directory via `pt-ssh-helper`.
    pub(crate) async fn scan_scratch_artifacts(
        self: &Arc<Self>,
        host_id: &str,
        config: Option<&SshHostConfig>,
        session_dir: &str,
    ) -> Result<Vec<ArtifactEntry>, HelperConnectError> {
        let client = self.get_or_connect(host_id, config).await?;
        match client
            .request(ControlRequest::ScratchScan {
                session_dir: session_dir.to_string(),
            })
            .await
        {
            Ok(ControlResponse::ScratchScan { artifacts }) => Ok(artifacts),
            Ok(_) => Err(HelperConnectError::Transport {
                host_id: host_id.to_string(),
                message: "unexpected response to ScratchScan".to_string(),
            }),
            Err(err) => Err(HelperConnectError::Transport {
                host_id: host_id.to_string(),
                message: err.to_string(),
            }),
        }
    }

    /// Stream a remote artifact (when `req.subasset_rel_path` is empty) or HTML subasset
    /// over a flow-controlled raw binary stream from `pt-ssh-helper`.
    pub(crate) async fn read_artifact_or_subasset(
        self: &Arc<Self>,
        host_id: &str,
        config: Option<&SshHostConfig>,
        req: RemoteArtifactReadRequest,
    ) -> Result<RemoteArtifactStreamResult, RemoteArtifactError> {
        let client = self
            .get_or_connect(host_id, config)
            .await
            .map_err(|err| {
                if err.is_permanent() {
                    RemoteArtifactError::HelperUnavailable(err)
                } else {
                    RemoteArtifactError::Transport(err.to_string())
                }
            })?;

        let stream_id = client.allocate_stream_id();
        // Register inbound stream BEFORE sending ControlRequest so early StreamData frames are never lost.
        let mut inbound = client.register_inbound_stream(stream_id);

        let resp = client
            .request(ControlRequest::ArtifactReadSubasset {
                stream_id,
                project_path: req.project_path,
                declared_cwds: req.declared_cwds,
                session_dir: req.session_dir,
                session_id: req.session_id,
                data_path: req.data_path,
                artifact_path: req.artifact_path,
                subasset_rel_path: req.subasset_rel_path,
            })
            .await
            .map_err(helper_client_err_to_artifact_err)?;

        let (resolved_path, project_rel_path, is_scratch) = match resp {
            ControlResponse::ArtifactStreamStarted {
                resolved_path,
                project_rel_path,
                is_scratch,
                ..
            } => (resolved_path, project_rel_path, is_scratch),
            _ => {
                return Err(RemoteArtifactError::Transport(
                    "unexpected response to ArtifactReadSubasset".to_string(),
                ));
            }
        };

        let mut bytes = Vec::new();
        while let Some(chunk) = inbound
            .next_chunk()
            .await
            .map_err(helper_client_err_to_artifact_err)?
        {
            let next_len = bytes.len().saturating_add(chunk.len());
            if next_len > MAX_ARTIFACT_BYTES {
                return Err(RemoteArtifactError::TooLarge {
                    size: next_len as u64,
                    max_bytes: MAX_ARTIFACT_BYTES as u64,
                });
            }
            bytes.extend_from_slice(&chunk);
        }

        Ok(RemoteArtifactStreamResult {
            resolved_path,
            project_rel_path,
            is_scratch,
            bytes,
        })
    }

    /// Run `polytoken export-session` on the remote host via `pt-ssh-helper` and stream
    /// the raw binary export directly to `out_dir/<session_id>.<ext>`.
    pub(crate) async fn export_session(
        self: &Arc<Self>,
        host_id: &str,
        config: Option<&SshHostConfig>,
        session_id: &str,
        format: ExportSessionFormat,
        out_dir: &Path,
    ) -> Result<PathBuf, RemoteExportError> {
        let client = self
            .get_or_connect(host_id, config)
            .await
            .map_err(|err| {
                if err.is_permanent() {
                    RemoteExportError::HelperUnavailable(err)
                } else {
                    RemoteExportError::Failed(err.to_string())
                }
            })?;

        std::fs::create_dir_all(out_dir)
            .map_err(|err| RemoteExportError::Failed(format!("create exports dir: {err}")))?;

        let stream_id = client.allocate_stream_id();
        let mut inbound = client.register_inbound_stream(stream_id);

        let resp = client
            .request(ControlRequest::ExportSessionStart {
                stream_id,
                session_id: session_id.to_string(),
                format: format.as_cli_arg().to_string(),
                data_path: config.and_then(|c| c.data_path.clone()),
                polytoken_bin: config.and_then(|c| c.polytoken_bin.clone()),
            })
            .await
            .map_err(|err| match err {
                HelperClientError::Remote(HelperWireError::InvalidArgument { message }) => {
                    RemoteExportError::InvalidArgument(message)
                }
                other => RemoteExportError::Failed(other.to_string()),
            })?;

        if !matches!(resp, ControlResponse::StreamStarted { .. }) {
            return Err(RemoteExportError::Failed(
                "unexpected response to ExportSessionStart".to_string(),
            ));
        }

        let ext = format.file_extension();
        let tmp_path = out_dir.join(format!(
            ".{session_id}.{ext}.tmp-{}",
            Uuid::new_v4().simple()
        ));

        struct LocalTmpGuard(Option<PathBuf>);
        impl Drop for LocalTmpGuard {
            fn drop(&mut self) {
                if let Some(path) = self.0.take() {
                    let _ = std::fs::remove_file(path);
                }
            }
        }

        let mut tmp_guard = LocalTmpGuard(Some(tmp_path.clone()));
        let mut out_file = tokio::fs::File::create(&tmp_path)
            .await
            .map_err(|err| RemoteExportError::Failed(format!("create local export temp file: {err}")))?;

        while let Some(chunk) = inbound
            .next_chunk()
            .await
            .map_err(|err| RemoteExportError::Failed(err.to_string()))?
        {
            out_file
                .write_all(&chunk)
                .await
                .map_err(|err| RemoteExportError::Failed(format!("write export chunk: {err}")))?;
        }
        out_file
            .flush()
            .await
            .map_err(|err| RemoteExportError::Failed(format!("flush export file: {err}")))?;
        drop(out_file);

        let final_path =
            pt_fleet::publish_unique_export_file(&tmp_path, out_dir, session_id, ext).map_err(
                |err| {
                    RemoteExportError::Failed(format!(
                        "finalize export file in {}: {err}",
                        out_dir.display()
                    ))
                },
            )?;
        tmp_guard.0 = None;
        Ok(final_path)
    }

    fn has_active_watches(&self, host_id: &str) -> bool {
        self.remote_watches
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .by_local_id
            .values()
            .any(|e| e.host_id == host_id)
    }

    // ========================================================================
    // Remote Config Watching (H11)
    // ========================================================================

    pub(crate) fn has_config_watch(&self, host_id: &str) -> bool {
        self.config_watch_hosts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .contains_key(host_id)
    }

    /// Enable and arm remote config watching for `host_id`.
    ///
    /// Connects to the host's helper if needed, starts `ConfigWatchStart`, and emits
    /// [`RemoteConfigEvent::WatchStarted`] with the initial/reconnected fingerprint.
    /// If the host is unreachable or has no helper, returns `Err` without emitting any
    /// config change event (unreachable = unknown, never changed).
    pub(crate) async fn start_config_watch(
        self: &Arc<Self>,
        host_id: &str,
        config: Option<&SshHostConfig>,
        debounce_ms: Option<u64>,
    ) -> Result<ConfigWatcherStatus, HelperConnectError> {
        self.config_watch_hosts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(host_id.to_string(), debounce_ms);

        let (client, generation) = self.get_or_connect_with_gen(host_id, config).await?;
        match self
            .arm_config_watch_for_host(host_id, &client, generation, config)
            .await
        {
            Ok(Some(status)) => Ok(status),
            Ok(None) => Ok(ConfigWatcherStatus::disabled()),
            Err(err) => Err(HelperConnectError::Transport {
                host_id: host_id.to_string(),
                message: err.to_string(),
            }),
        }
    }

    /// Stop remote config watching for `host_id` and notify the helper if connected.
    #[allow(dead_code)]
    pub(crate) async fn stop_config_watch(&self, host_id: &str) {
        self.config_watch_hosts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(host_id);
        self.config_watch_armed_gen
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(host_id);
        if let Some(client) = self.live_client(host_id) {
            if !client.is_closed() {
                let _ = client.request(ControlRequest::ConfigWatchStop).await;
            }
        }
    }

    async fn arm_config_watch_for_host(
        &self,
        host_id: &str,
        client: &HelperClient,
        generation: u64,
        config: Option<&SshHostConfig>,
    ) -> Result<Option<ConfigWatcherStatus>, HelperClientError> {
        let debounce_ms = {
            let hosts = self
                .config_watch_hosts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match hosts.get(host_id) {
                Some(&d) => d,
                None => return Ok(None),
            }
        };
        {
            let armed = self
                .config_watch_armed_gen
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some((armed_gen, status)) = armed.get(host_id) {
                if *armed_gen == generation {
                    return Ok(Some(status.clone()));
                }
            }
        }

        let resp = client
            .request(ControlRequest::ConfigWatchStart {
                config_path_override: config.and_then(|c| c.config_path.clone()),
                debounce_ms,
            })
            .await?;

        match resp {
            ControlResponse::ConfigWatchStarted {
                status,
                fingerprint,
            } => {
                self.config_watch_armed_gen
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .insert(host_id.to_string(), (generation, status.clone()));
                self.emit_remote_config_event(RemoteConfigEvent::WatchStarted {
                    host_id: host_id.to_string(),
                    status: status.clone(),
                    fingerprint,
                });
                Ok(Some(status))
            }
            ControlResponse::ConfigWatchStatus(status) => {
                self.config_watch_armed_gen
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .insert(host_id.to_string(), (generation, status.clone()));
                self.emit_remote_config_event(RemoteConfigEvent::WatchStarted {
                    host_id: host_id.to_string(),
                    status: status.clone(),
                    fingerprint: None,
                });
                Ok(Some(status))
            }
            _ => Err(HelperClientError::UnexpectedResponse {
                expected: "ConfigWatchStarted",
            }),
        }
    }

    fn clear_remote_watch_ids(&self, host_id: &str) {
        let mut reg = self
            .remote_watches
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        reg.by_remote_id.retain(|(h, _), _| h != host_id);
        for entry in reg.by_local_id.values_mut() {
            if entry.host_id == host_id {
                entry.remote_watch_id = None;
                entry.remote_gen = None;
            }
        }
    }

    fn drain_watches_for_host(&self, host_id: &str, reason: &str) {
        let streams_to_close: Vec<String> = {
            let mut reg = self
                .remote_watches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            reg.by_remote_id.retain(|(h, _), _| h != host_id);
            let mut closed = Vec::new();
            reg.by_local_id.retain(|_, entry| {
                if entry.host_id == host_id {
                    closed.push(entry.stream_name.clone());
                    false
                } else {
                    true
                }
            });
            closed
        };
        for stream_name in streams_to_close {
            self.streams.close(&stream_name, Some(reason.to_string()));
        }
    }

    fn remove_watch_with_error(&self, local_id: &str, reason: String) {
        let removed = {
            let mut reg = self
                .remote_watches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let entry = reg.by_local_id.remove(local_id);
            if let Some(ref e) = entry {
                if let Some(ref rid) = e.remote_watch_id {
                    reg.by_remote_id.remove(&(e.host_id.clone(), rid.clone()));
                }
            }
            entry
        };
        if let Some(entry) = removed {
            self.streams.close(&entry.stream_name, Some(reason));
        }
    }

    fn stream_name_for_remote(&self, host_id: &str, remote_watch_id: &str) -> Option<String> {
        let reg = self
            .remote_watches
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let local_id = reg
            .by_remote_id
            .get(&(host_id.to_string(), remote_watch_id.to_string()))?;
        reg.by_local_id.get(local_id).map(|e| e.stream_name.clone())
    }

    fn push_watch_event(&self, stream_name: &str, payload: &FsWatchEvent) {
        if let Ok(val) = serde_json::to_value(payload) {
            self.streams.push_json(stream_name, val);
        }
    }

    fn push_rescan(&self, stream_name: &str) {
        self.push_watch_event(
            stream_name,
            &FsWatchEvent {
                kind: FsWatchEventKind::Rescan,
                paths: Vec::new(),
            },
        );
    }

    fn push_rescan_all_for_host(&self, host_id: &str) {
        let streams: Vec<String> = {
            let reg = self
                .remote_watches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            reg.by_local_id
                .values()
                .filter(|e| e.host_id == host_id)
                .map(|e| e.stream_name.clone())
                .collect()
        };
        for stream_name in streams {
            self.push_rescan(&stream_name);
        }
    }

    /// Re-arm all active remote watches for `host_id` on `client` (`generation`).
    ///
    /// Serializes each watch with its `op_lock` so concurrent `watch_update` calls
    /// never race or leak remote watchers, retries transient `FsWatchStart` failures
    /// with bounded exponential backoff, and closes/removes watches that fail permanently
    /// or exhaust retries with an inspectable error reason on the stream.
    async fn rearm_watches_for_host(&self, host_id: &str, generation: u64, client: &HelperClient) {
        let mut pending: Vec<String> = {
            let mut reg = self
                .remote_watches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            reg.by_remote_id.retain(|(h, _), _| h != host_id);
            reg.by_local_id
                .iter_mut()
                .filter(|(_, e)| e.host_id == host_id && e.remote_gen != Some(generation))
                .map(|(local_id, e)| {
                    e.remote_watch_id = None;
                    e.remote_gen = None;
                    local_id.clone()
                })
                .collect()
        };

        let mut backoff = self.timeouts.rearm_initial_backoff;
        let max_retries = self.timeouts.rearm_max_retries;

        for attempt in 0..=max_retries {
            if pending.is_empty()
                || client.is_closed()
                || self.shutting_down.load(Ordering::Acquire)
            {
                return;
            }
            if attempt > 0 {
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(self.timeouts.rearm_max_backoff);
                if client.is_closed() || self.shutting_down.load(Ordering::Acquire) {
                    return;
                }
            }

            let mut next_pending = Vec::new();
            for local_id in pending {
                if client.is_closed() || self.shutting_down.load(Ordering::Acquire) {
                    return;
                }
                if self.active_client_for_gen(host_id, generation).await.is_none() {
                    return;
                }

                let op_lock = {
                    let reg = self
                        .remote_watches
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    match reg.by_local_id.get(&local_id) {
                        Some(entry) if entry.host_id == host_id => Arc::clone(&entry.op_lock),
                        _ => continue,
                    }
                };

                let _op_guard = op_lock.lock().await;

                let (root, paths, stream_name) = {
                    let reg = self
                        .remote_watches
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    let Some(entry) = reg.by_local_id.get(&local_id) else {
                        continue;
                    };
                    if entry.host_id != host_id {
                        continue;
                    }
                    if entry.remote_gen == Some(generation) && entry.remote_watch_id.is_some() {
                        // Already recovered on this generation (e.g. via `watch_update`).
                        continue;
                    }
                    (
                        entry.root.clone(),
                        entry.paths.clone(),
                        entry.stream_name.clone(),
                    )
                };

                match client
                    .request(ControlRequest::FsWatchStart {
                        root,
                        paths: paths.clone(),
                    })
                    .await
                {
                    Ok(ControlResponse::FsWatch(resp)) => {
                        let installed = {
                            let mut reg_guard = self
                                .remote_watches
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            let reg = &mut *reg_guard;
                            if let Some(entry) = reg.by_local_id.get_mut(&local_id) {
                                if let Some(prev_rid) =
                                    entry.remote_watch_id.replace(resp.watch_id.clone())
                                {
                                    reg.by_remote_id.remove(&(host_id.to_string(), prev_rid));
                                }
                                entry.remote_gen = Some(generation);
                                reg.by_remote_id.insert(
                                    (host_id.to_string(), resp.watch_id.clone()),
                                    local_id.clone(),
                                );
                                true
                            } else {
                                false
                            }
                        };
                        if installed {
                            self.push_rescan(&stream_name);
                        } else if !client.is_closed() {
                            let _ = client
                                .request(ControlRequest::FsWatchStop {
                                    watch_id: resp.watch_id,
                                })
                                .await;
                        }
                    }
                    Ok(_) => {
                        self.remove_watch_with_error(
                            &local_id,
                            "rearm_failed: unexpected response to FsWatchStart".to_string(),
                        );
                    }
                    Err(HelperClientError::Disconnected) => {
                        // Transport lost; stop re-arming this generation and let the
                        // event pump's reconnect loop establish the next generation.
                        return;
                    }
                    Err(err) => {
                        if is_permanent_rearm_error(&err) || attempt >= max_retries {
                            self.remove_watch_with_error(
                                &local_id,
                                format!("rearm_failed: {err}"),
                            );
                        } else {
                            next_pending.push(local_id);
                        }
                    }
                }
            }
            pending = next_pending;
        }
    }
}

fn is_permanent_rearm_error(err: &HelperClientError) -> bool {
    match err {
        HelperClientError::ProtocolMismatch { .. } | HelperClientError::Protocol(_) => true,
        HelperClientError::Remote(wire) => matches!(
            wire,
            HelperWireError::PathOutsideRoot { .. }
                | HelperWireError::InvalidPath { .. }
                | HelperWireError::InvalidArgument { .. }
                | HelperWireError::NotADirectory { .. }
                | HelperWireError::PermissionDenied { .. }
                | HelperWireError::Unsupported { .. }
                | HelperWireError::ProtocolError { .. }
        ),
        _ => false,
    }
}

async fn run_host_event_pump(
    weak: Weak<HelperManager>,
    host_id: String,
    generation: u64,
    mut events_rx: broadcast::Receiver<HelperEvent>,
    mut closed_rx: watch::Receiver<bool>,
) {
    loop {
        let recv_res = tokio::select! {
            biased;
            res = events_rx.recv() => res,
            changed = closed_rx.wait_for(|&closed| closed) => {
                let _ = changed;
                break;
            }
        };
        match recv_res {
            Ok(event) => {
                let Some(manager) = weak.upgrade() else {
                    return;
                };
                match event {
                    HelperEvent::FsWatch { watch_id, payload } => {
                        if let Some(stream_name) =
                            manager.stream_name_for_remote(&host_id, &watch_id)
                        {
                            manager.push_watch_event(&stream_name, &payload);
                        }
                    }
                    HelperEvent::FsWatchOverflowRescan { watch_id } => {
                        if let Some(stream_name) =
                            manager.stream_name_for_remote(&host_id, &watch_id)
                        {
                            manager.push_rescan(&stream_name);
                        }
                    }
                    HelperEvent::PtyOutput {
                        terminal_id,
                        seq,
                        data_base64,
                    } => {
                        if let Ok(bytes) = BASE64.decode(&data_base64) {
                            if manager.remote_ptys.on_pty_output(
                                &host_id,
                                generation,
                                &terminal_id,
                                seq,
                                &bytes,
                            ) {
                                manager.spawn_remote_pty_resync(&host_id, generation, &terminal_id);
                            }
                        }
                    }
                    HelperEvent::PtyOverflow {
                        terminal_id,
                        seq,
                        dropped,
                    } => {
                        if manager.remote_ptys.on_pty_overflow(
                            &host_id,
                            generation,
                            &terminal_id,
                            seq,
                            dropped,
                        ) {
                            manager.spawn_remote_pty_resync(&host_id, generation, &terminal_id);
                        }
                    }
                    HelperEvent::PtyExit {
                        terminal_id,
                        exit_code,
                    } => {
                        manager.handle_remote_pty_exit(
                            &host_id,
                            generation,
                            &terminal_id,
                            exit_code,
                        );
                    }
                    HelperEvent::ConfigChanged {
                        config_path,
                        generation: cfg_gen,
                        fingerprint,
                    } => {
                        manager.emit_remote_config_event(RemoteConfigEvent::ConfigChanged {
                            host_id: host_id.clone(),
                            config_path,
                            generation: cfg_gen,
                            fingerprint,
                        });
                    }
                    HelperEvent::ConfigWatchStatus { status } => {
                        manager.emit_remote_config_event(RemoteConfigEvent::WatchStatus {
                            host_id: host_id.clone(),
                            status,
                        });
                    }
                }
            }
            Err(broadcast::error::RecvError::Lagged(skipped)) => {
                // Never drop watcher, config-watch, or PTY events silently on broadcast lag:
                // emit rescan for watches, refresh config fingerprint, and resync live remote PTYs.
                let Some(manager) = weak.upgrade() else {
                    return;
                };
                manager.push_rescan_all_for_host(&host_id);
                let ptys_to_resync = manager
                    .remote_ptys
                    .mark_host_ptys_for_resync(&host_id, generation, skipped);
                for tid in ptys_to_resync {
                    manager.spawn_remote_pty_resync(&host_id, generation, &tid);
                }
                if manager.has_config_watch(&host_id) {
                    if let Some(client) = manager.live_client(&host_id) {
                        let weak_mgr = Arc::downgrade(&manager);
                        let host_for_fp = host_id.clone();
                        tokio::spawn(async move {
                            if let Ok(ControlResponse::ConfigFingerprint {
                                config_path,
                                fingerprint,
                            }) = client
                                .request(ControlRequest::ConfigFingerprint {
                                    config_path_override: None,
                                })
                                .await
                            {
                                if let Some(mgr) = weak_mgr.upgrade() {
                                    let status = config_path
                                        .map(ConfigWatcherStatus::active)
                                        .unwrap_or_else(ConfigWatcherStatus::disabled);
                                    mgr.emit_remote_config_event(RemoteConfigEvent::WatchStarted {
                                        host_id: host_for_fp,
                                        status,
                                        fingerprint,
                                    });
                                }
                            }
                        });
                    }
                }
            }
            Err(broadcast::error::RecvError::Closed) => break,
        }
    }

    // Helper client disconnected: mark prior remote PTYs ended, clear remote watch IDs,
    // and reconnect with backoff if this host is still configured, has active watches,
    // and was not manually disconnected.
    let Some(manager) = weak.upgrade() else {
        return;
    };
    manager.remote_ptys.mark_host_disconnected(&host_id, generation);
    if manager.shutting_down.load(Ordering::Acquire) {
        return;
    }

    let reconnect_cfg = {
        let slot_lock = manager.slot_for(&host_id);
        let mut slot = slot_lock.lock().await;
        if slot.generation != generation || slot.manual_disconnect {
            return;
        }
        slot.client = None;
        slot.env_info = None;
        manager
            .live_clients
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&host_id);
        if let Some(rearm) = manager
            .rearm_tasks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&host_id)
        {
            rearm.abort();
        }
        manager.clear_remote_watch_ids(&host_id);
        manager
            .config_watch_armed_gen
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&host_id);
        let cfg = slot
            .last_config
            .clone()
            .filter(|c| manager.is_host_configured(&host_id, c));
        if (manager.has_active_watches(&host_id) || manager.has_config_watch(&host_id))
            && cfg.is_some()
        {
            slot.reconnect_active = true;
            cfg
        } else {
            slot.reconnect_active = false;
            None
        }
    };

    if let Some(cfg) = reconnect_cfg {
        run_host_reconnect_loop(weak, host_id, generation, cfg).await;
    }
}

async fn wait_for_deferred_exit_deadline(
    mut deadline_rx: watch::Receiver<Option<tokio::time::Instant>>,
) -> tokio::time::Instant {
    loop {
        let current = *deadline_rx.borrow_and_update();
        if let Some(deadline) = current {
            tokio::time::sleep_until(deadline).await;
            return deadline;
        }
        if deadline_rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

async fn resync_remote_pty(
    weak: Weak<HelperManager>,
    host_id: String,
    connection_gen: u64,
    terminal_id: String,
) {
    const INITIAL_RETRY_BACKOFF: Duration = Duration::from_millis(50);
    const MAX_RETRY_BACKOFF: Duration = Duration::from_secs(2);
    const MAX_EXITED_RESYNC_RETRIES: usize = 5;
    let mut retry_backoff = INITIAL_RETRY_BACKOFF;
    let mut exited_retry_attempts: usize = 0;

    loop {
        let Some(manager) = weak.upgrade() else {
            return;
        };
        if manager.shutting_down.load(Ordering::Acquire) {
            manager.remote_ptys.clear_resync_in_flight(
                &host_id,
                connection_gen,
                &terminal_id,
            );
            return;
        }
        let Some(deadline_rx) =
            manager
                .remote_ptys
                .prepare_resync_pass(&host_id, connection_gen, &terminal_id)
        else {
            return;
        };
        let Some(client) = manager.active_client_for_gen(&host_id, connection_gen).await else {
            manager
                .remote_ptys
                .mark_host_disconnected(&host_id, connection_gen);
            return;
        };
        let rpc_res = tokio::select! {
            biased;
            deadline = wait_for_deferred_exit_deadline(deadline_rx.clone()) => {
                manager.remote_ptys.flush_deferred_exit_if_expired(
                    &host_id,
                    connection_gen,
                    &terminal_id,
                    deadline,
                );
                return;
            }
            res = client.request(ControlRequest::PtyAttach {
                terminal_id: terminal_id.clone(),
            }) => res,
        };
        match rpc_res {
            Ok(ControlResponse::PtyAttach(attached)) => {
                retry_backoff = INITIAL_RETRY_BACKOFF;
                let bytes = BASE64
                    .decode(&attached.scrollback_base64)
                    .unwrap_or_default();
                let needs_another_pass = manager.remote_ptys.apply_attach_resync(
                    &host_id,
                    connection_gen,
                    &terminal_id,
                    attached.terminal.into(),
                    &bytes,
                    attached.scrollback_seq,
                );
                if !needs_another_pass {
                    return;
                }
            }
            Err(HelperClientError::Remote(HelperWireError::PtyNotFound { .. }))
            | Err(HelperClientError::Remote(HelperWireError::PtyClosed { .. })) => {
                manager.remote_ptys.mark_terminal_exited(
                    &host_id,
                    connection_gen,
                    &terminal_id,
                    "eof",
                );
                return;
            }
            Err(HelperClientError::Disconnected) => {
                manager
                    .remote_ptys
                    .mark_host_disconnected(&host_id, connection_gen);
                return;
            }
            Err(HelperClientError::TooManyInFlight { .. })
            | Err(HelperClientError::Timeout { .. }) => {
                match manager.remote_ptys.mark_resync_retry_pending(
                    &host_id,
                    connection_gen,
                    &terminal_id,
                ) {
                    ResyncRetryState::Stop => return,
                    ResyncRetryState::RetryAlive => {}
                    ResyncRetryState::RetryExited => {
                        exited_retry_attempts += 1;
                        if exited_retry_attempts > MAX_EXITED_RESYNC_RETRIES {
                            manager.remote_ptys.clear_resync_in_flight(
                                &host_id,
                                connection_gen,
                                &terminal_id,
                            );
                            return;
                        }
                    }
                }
                tokio::select! {
                    biased;
                    deadline = wait_for_deferred_exit_deadline(deadline_rx) => {
                        manager.remote_ptys.flush_deferred_exit_if_expired(
                            &host_id,
                            connection_gen,
                            &terminal_id,
                            deadline,
                        );
                        return;
                    }
                    _ = tokio::time::sleep(retry_backoff) => {}
                }
                retry_backoff = (retry_backoff * 2).min(MAX_RETRY_BACKOFF);
            }
            _ => {
                manager.remote_ptys.clear_resync_in_flight(
                    &host_id,
                    connection_gen,
                    &terminal_id,
                );
                return;
            }
        }
    }
}

async fn run_host_reconnect_loop(
    weak: Weak<HelperManager>,
    host_id: String,
    generation: u64,
    cfg: SshHostConfig,
) {
    let mut backoff = match weak.upgrade() {
        Some(m) => m.timeouts.reconnect_initial_backoff,
        None => return,
    };
    loop {
        tokio::time::sleep(backoff).await;
        let Some(manager) = weak.upgrade() else {
            return;
        };
        if manager.shutting_down.load(Ordering::Acquire)
            || (!manager.has_active_watches(&host_id) && !manager.has_config_watch(&host_id))
            || !manager.is_host_configured(&host_id, &cfg)
        {
            manager.clear_reconnect_active(&host_id, generation).await;
            return;
        }
        match manager.reconnect_if_stale(&host_id, generation, &cfg).await {
            Ok(_) => return,
            Err(err) if err.is_permanent() => {
                manager
                    .handle_permanent_reconnect_error(&host_id, generation, &err)
                    .await;
                return;
            }
            Err(_) => {
                backoff = (backoff * 2).min(manager.timeouts.reconnect_max_backoff);
            }
        }
    }
}

fn helper_client_err_to_watcher_err(err: HelperClientError) -> WatcherError {
    match err {
        HelperClientError::Remote(wire_err) => wire_err.into_watcher_error(),
        other => WatcherError::Io(std::io::Error::other(other.to_string())),
    }
}

fn helper_client_err_to_prompt_history_rpc_err(host_id: &str, err: HelperClientError) -> RpcError {
    match err {
        HelperClientError::Remote(HelperWireError::Unsupported { message }) => RpcError {
            code: "unsupported_remote".to_string(),
            message,
            http_status: None,
            retryable: Some(false),
            raw: Some(serde_json::json!({ "host_id": host_id })),
        },
        HelperClientError::Remote(HelperWireError::InvalidArgument { message }) => RpcError {
            code: "invalid_argument".to_string(),
            message,
            http_status: None,
            retryable: Some(false),
            raw: None,
        },
        HelperClientError::Remote(wire_err) => RpcError {
            code: "io_error".to_string(),
            message: wire_err.to_string(),
            http_status: None,
            retryable: Some(false),
            raw: Some(serde_json::json!({ "host_id": host_id })),
        },
        other => RpcError {
            code: "io_error".to_string(),
            message: format!("SSH helper prompt history request failed on {host_id}: {other}"),
            http_status: None,
            retryable: Some(true),
            raw: Some(serde_json::json!({ "host_id": host_id })),
        },
    }
}

fn helper_client_err_to_artifact_err(err: HelperClientError) -> RemoteArtifactError {
    match err {
        HelperClientError::Remote(wire_err) => match wire_err {
            HelperWireError::InvalidPath { message } => RemoteArtifactError::InvalidPath(message),
            HelperWireError::PathOutsideRoot { message }
            | HelperWireError::PermissionDenied { message } => {
                RemoteArtifactError::AccessDenied(message)
            }
            HelperWireError::NotFound { message } | HelperWireError::NotAFile { message } => {
                RemoteArtifactError::NotFound(message)
            }
            HelperWireError::FileTooLarge {
                size, max_bytes, ..
            } => RemoteArtifactError::TooLarge { size, max_bytes },
            other => RemoteArtifactError::Transport(other.to_string()),
        },
        other => RemoteArtifactError::Transport(other.to_string()),
    }
}
/// POSIX `/bin/sh` launch script sent over `ssh -T ... /bin/sh -s`.
///
/// Picks the newest executable matching `~/.local/lib/polytome/pt-ssh-helper-<proto>-*`
/// (or `~/.local/lib/polytome/pt-ssh-helper`), then `exec`s it with `--stdio`.
/// Emits `PT-SSH-HELPER-MISSING` on stderr and exits 127 when not installed.
pub(crate) fn helper_launch_script() -> String {
    format!(
        "dir=\"$HOME/.local/lib/polytome\"\n\
         helper=\"\"\n\
         for candidate in \"$dir\"/pt-ssh-helper-{HELPER_PROTOCOL_VERSION}-* \"$dir/pt-ssh-helper\"; do\n\
           if [ -f \"$candidate\" ] && [ -x \"$candidate\" ]; then\n\
             if [ -z \"$helper\" ] || [ \"$candidate\" -nt \"$helper\" ]; then\n\
               helper=\"$candidate\"\n\
             fi\n\
           fi\n\
         done\n\
         if [ -z \"$helper\" ]; then\n\
           echo \"{HELPER_MISSING_MARKER}\" >&2\n\
           exit 127\n\
         fi\n\
         exec \"$helper\" --stdio\n"
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use pt_fleet::{BoxFuture, HostFs, LocalHostFs, SshExecStream, SshOutput, TunnelStream};
    use pt_host::{
        format_ready_marker, read_frame, write_frame, ControlRequest, ControlResponse, Frame,
        FrameKind, HelperWireError, RemoteHostFs, MAX_FRAME_BYTES,
    };
    use tokio::io::AsyncWriteExt;

    #[derive(Clone, Copy)]
    enum MockBehavior {
        StallBeforeReady,
        StallOnHello,
        StallOnFsRead,
        StallOnCasWriteCommit,
        Healthy,
    }

    struct ScriptedSshRunner {
        behaviors: Vec<MockBehavior>,
        spawn_count: Arc<AtomicUsize>,
        cas_write_count: Arc<AtomicUsize>,
    }

    impl ScriptedSshRunner {
        fn new(behaviors: Vec<MockBehavior>) -> (Self, Arc<AtomicUsize>, Arc<AtomicUsize>) {
            let spawn_count = Arc::new(AtomicUsize::new(0));
            let cas_write_count = Arc::new(AtomicUsize::new(0));
            (
                Self {
                    behaviors,
                    spawn_count: Arc::clone(&spawn_count),
                    cas_write_count: Arc::clone(&cas_write_count),
                },
                spawn_count,
                cas_write_count,
            )
        }
    }

    impl SshRunner for ScriptedSshRunner {
        fn run_command<'a>(
            &'a self,
            _alias: &'a str,
            _script: &'a str,
        ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
            Box::pin(async {
                Ok(SshOutput {
                    status: Some(0),
                    stdout: String::new(),
                    stderr: String::new(),
                })
            })
        }

        fn open_tunnel<'a>(
            &'a self,
            alias: &'a str,
            _remote_port: u16,
        ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
            let alias = alias.to_string();
            Box::pin(async move { Err(FleetError::Ssh(format!("no tunnel in test ({alias})"))) })
        }

        fn spawn_exec_stream<'a>(
            &'a self,
            _alias: &'a str,
            _script: &'a str,
        ) -> BoxFuture<'a, Result<SshExecStream, FleetError>> {
            let idx = self.spawn_count.fetch_add(1, Ordering::SeqCst);
            let behavior = self
                .behaviors
                .get(idx)
                .copied()
                .unwrap_or(MockBehavior::Healthy);
            let cas_write_count = Arc::clone(&self.cas_write_count);

            Box::pin(async move {
                let (client_read, mut server_write) = tokio::io::duplex(64 * 1024);
                let (mut server_read, client_write) = tokio::io::duplex(64 * 1024);

                tokio::spawn(async move {
                    if matches!(behavior, MockBehavior::StallBeforeReady) {
                        // Hold stream open indefinitely without writing ready marker.
                        let _keep = (server_read, server_write);
                        std::future::pending::<()>().await;
                        return;
                    }

                    let marker = format_ready_marker(HELPER_PROTOCOL_VERSION);
                    if server_write.write_all(marker.as_bytes()).await.is_err() {
                        return;
                    }
                    if server_write.flush().await.is_err() {
                        return;
                    }

                    while let Ok(Some(frame)) = read_frame(&mut server_read, MAX_FRAME_BYTES).await
                    {
                        if frame.kind != FrameKind::ControlRequest {
                            continue;
                        }
                        let req: ControlRequest = match serde_json::from_slice(&frame.payload) {
                            Ok(r) => r,
                            Err(_) => break,
                        };
                        match (&req, behavior) {
                            (ControlRequest::Hello { .. }, MockBehavior::StallOnHello) => {
                                let _keep = (server_read, server_write);
                                std::future::pending::<()>().await;
                                return;
                            }
                            (ControlRequest::FsReadText { .. }, MockBehavior::StallOnFsRead) => {
                                let _keep = (server_read, server_write);
                                std::future::pending::<()>().await;
                                return;
                            }
                            (
                                ControlRequest::FsWriteTextCas {
                                    root,
                                    rel_path,
                                    content,
                                    ..
                                },
                                MockBehavior::StallOnCasWriteCommit,
                            ) => {
                                cas_write_count.fetch_add(1, Ordering::SeqCst);
                                let _ = std::fs::write(Path::new(root).join(rel_path), content);
                                // Stall without replying to simulate lost/stalled CAS reply.
                                let _keep = (server_read, server_write);
                                std::future::pending::<()>().await;
                                return;
                            }
                            _ => {}
                        }

                        let res: Result<ControlResponse, HelperWireError> = match req {
                            ControlRequest::Hello { .. } => Ok(ControlResponse::Hello {
                                protocol_version: HELPER_PROTOCOL_VERSION,
                                pid: 1000 + idx as u32,
                                os: "linux".to_string(),
                                arch: "x86_64".to_string(),
                                home_dir: Some("/remote/home".to_string()),
                                config_root: None,
                            }),
                            ControlRequest::Ping { nonce } => Ok(ControlResponse::Pong { nonce }),
                            ControlRequest::FsReadText {
                                root,
                                rel_path,
                                max_bytes,
                            } => LocalHostFs
                                .read_text(Path::new(&root), &rel_path, max_bytes)
                                .await
                                .map(ControlResponse::FsReadText)
                                .map_err(HelperWireError::from),
                            ControlRequest::FsWriteTextCas {
                                root,
                                rel_path,
                                content,
                                expected_sha256,
                            } => {
                                cas_write_count.fetch_add(1, Ordering::SeqCst);
                                LocalHostFs
                                    .write_text_cas(
                                        Path::new(&root),
                                        &rel_path,
                                        &content,
                                        expected_sha256.as_deref(),
                                    )
                                    .await
                                    .map(ControlResponse::FsWriteTextCas)
                                    .map_err(HelperWireError::from)
                            }
                            _ => Err(HelperWireError::Unsupported {
                                message: "unsupported in mock".to_string(),
                            }),
                        };
                        let reply = match res {
                            Ok(resp) => {
                                Frame::json(FrameKind::ControlResponse, frame.id, &resp).unwrap()
                            }
                            Err(err) => {
                                Frame::json(FrameKind::ControlError, frame.id, &err).unwrap()
                            }
                        };
                        if write_frame(&mut server_write, &reply, MAX_FRAME_BYTES)
                            .await
                            .is_err()
                        {
                            break;
                        }
                        if server_write.flush().await.is_err() {
                            break;
                        }
                    }
                });

                Ok(SshExecStream::from_parts(
                    Box::new(client_read),
                    Box::new(client_write),
                ))
            })
        }
    }

    fn host_cfg(alias: &str, data_path: Option<&str>) -> SshHostConfig {
        SshHostConfig {
            alias: alias.to_string(),
            data_path: data_path.map(str::to_string),
            polytoken_bin: None,
            config_path: None,
        }
    }

    #[tokio::test]
    async fn stalled_startup_and_hello_timeout_then_recover_cleanly() {
        let (runner, spawns, _) = ScriptedSshRunner::new(vec![
            MockBehavior::StallBeforeReady,
            MockBehavior::StallOnHello,
            MockBehavior::Healthy,
        ]);
        let mgr = Arc::new(HelperManager::with_timeouts(
            Arc::new(runner),
            StreamHub::default(),
            HelperManagerTimeouts {
                connect: Duration::from_millis(80),
                rpc: Duration::from_millis(120),
                ..HelperManagerTimeouts::default()
            },
        ));
        let cfg = host_cfg("devbox", None);

        // 1. Stalled before ready marker times out promptly and releases per-host mutex.
        let err1 = mgr
            .get_or_connect("ssh:devbox", Some(&cfg))
            .await
            .err()
            .expect("stalled ready marker must time out");
        assert!(
            matches!(err1, HelperConnectError::Transport { ref message, .. } if message.contains("timed out")),
            "expected timeout transport error, got {err1:?}"
        );

        // 2. Stalled on Hello handshake times out promptly and tears down the client.
        let err2 = mgr
            .get_or_connect("ssh:devbox", Some(&cfg))
            .await
            .err()
            .expect("stalled hello must time out");
        assert!(
            matches!(err2, HelperConnectError::Transport { ref message, .. } if message.contains("timed out")),
            "expected hello timeout transport error, got {err2:?}"
        );

        // 3. Subsequent attempt connects cleanly to healthy helper.
        let client = mgr
            .get_or_connect("ssh:devbox", Some(&cfg))
            .await
            .expect("third attempt should connect cleanly");
        assert_eq!(client.ping(42).await.expect("ping"), 42);
        assert_eq!(spawns.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn stalled_rpc_times_out_evicts_client_and_reconnects() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-helper-mgr-rpc-timeout-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("hello.txt"), "ok\n").unwrap();

        let (runner, spawns, _) = ScriptedSshRunner::new(vec![
            MockBehavior::StallOnFsRead,
            MockBehavior::Healthy,
        ]);
        let mgr = Arc::new(HelperManager::with_timeouts(
            Arc::new(runner),
            StreamHub::default(),
            HelperManagerTimeouts {
                connect: Duration::from_millis(200),
                rpc: Duration::from_millis(80),
                ..HelperManagerTimeouts::default()
            },
        ));
        let cfg = host_cfg("devbox", None);

        let client1 = mgr
            .get_or_connect("ssh:devbox", Some(&cfg))
            .await
            .expect("connect 1");
        let fs1 = RemoteHostFs::new("ssh:devbox", client1.clone());
        let err = fs1
            .read_text(&tmp, "hello.txt", None)
            .await
            .expect_err("stalled read must time out");
        assert!(
            matches!(err, HostFsError::Io(ref io_err) if io_err.kind() == std::io::ErrorKind::TimedOut),
            "expected TimedOut Io error, got {err:?}"
        );
        assert!(
            client1.is_closed(),
            "timed-out client must be closed immediately so it cannot be reused"
        );

        // Next lookup evicts the closed client and connects a fresh healthy helper.
        let client2 = mgr
            .get_or_connect("ssh:devbox", Some(&cfg))
            .await
            .expect("reconnect 2");
        assert!(!client2.is_closed());
        let read = RemoteHostFs::new("ssh:devbox", client2)
            .read_text(&tmp, "hello.txt", None)
            .await
            .expect("read after reconnect");
        assert_eq!(read.content, "ok\n");
        assert_eq!(spawns.load(Ordering::SeqCst), 2);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn timed_out_cas_save_is_outcome_unknown_and_never_auto_retries() {
        let tmp = std::env::temp_dir().join(format!(
            "pt-helper-mgr-cas-timeout-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("doc.txt"), "before\n").unwrap();

        let (runner, _, cas_writes) = ScriptedSshRunner::new(vec![
            MockBehavior::StallOnCasWriteCommit,
            MockBehavior::Healthy,
        ]);
        let mgr = Arc::new(HelperManager::with_timeouts(
            Arc::new(runner),
            StreamHub::default(),
            HelperManagerTimeouts {
                connect: Duration::from_millis(200),
                rpc: Duration::from_millis(80),
                ..HelperManagerTimeouts::default()
            },
        ));
        let cfg = host_cfg("devbox", None);

        let client = mgr
            .get_or_connect("ssh:devbox", Some(&cfg))
            .await
            .expect("connect");
        let fs = RemoteHostFs::new("ssh:devbox", client.clone());
        let err = fs
            .write_text_cas(&tmp, "doc.txt", "after\n", None)
            .await
            .expect_err("stalled CAS save must time out");
        match err {
            HostFsError::Io(io_err) => {
                assert_eq!(io_err.kind(), std::io::ErrorKind::TimedOut);
                assert!(
                    io_err.to_string().contains("save outcome is unknown"),
                    "unexpected CAS timeout error: {io_err}"
                );
            }
            other => panic!("expected TimedOut Io error, got {other:?}"),
        }
        assert!(client.is_closed(), "timed-out CAS save must close client");
        assert_eq!(
            cas_writes.load(Ordering::SeqCst),
            1,
            "CAS write must NEVER be auto-retried on timeout"
        );
        assert_eq!(std::fs::read_to_string(tmp.join("doc.txt")).unwrap(), "after\n");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn removing_or_modifying_host_disconnects_cached_helper_and_blocks_reuse() {
        let (runner, spawns, _) = ScriptedSshRunner::new(vec![
            MockBehavior::Healthy,
            MockBehavior::Healthy,
        ]);
        let mgr = Arc::new(HelperManager::with_timeouts(
            Arc::new(runner),
            StreamHub::default(),
            HelperManagerTimeouts {
                connect: Duration::from_millis(200),
                rpc: Duration::from_millis(200),
                ..HelperManagerTimeouts::default()
            },
        ));
        let cfg_v1 = host_cfg("devbox", Some("/data/v1"));
        let cfg_v2 = host_cfg("devbox", Some("/data/v2"));

        let c1 = mgr
            .get_or_connect("ssh:devbox", Some(&cfg_v1))
            .await
            .expect("connect v1");
        assert!(!c1.is_closed());
        assert_eq!(spawns.load(Ordering::SeqCst), 1);

        // Same config reuses cached client.
        let c1_again = mgr
            .get_or_connect("ssh:devbox", Some(&cfg_v1))
            .await
            .expect("reuse v1");
        assert_eq!(spawns.load(Ordering::SeqCst), 1);
        assert!(!c1_again.is_closed());

        // Modifying host config proactively disconnects c1 and forces a fresh connection.
        mgr.sync_configured_hosts(std::slice::from_ref(&cfg_v2))
            .await;
        assert!(c1.is_closed(), "modifying host config must disconnect cached helper");

        let c2 = mgr
            .get_or_connect("ssh:devbox", Some(&cfg_v2))
            .await
            .expect("connect v2");
        assert!(!c2.is_closed());
        assert_eq!(spawns.load(Ordering::SeqCst), 2);

        // Removing host config via get_or_connect(None) disconnects c2 and blocks reuse.
        let unconfigured = mgr.get_or_connect("ssh:devbox", None).await;
        assert!(matches!(
            unconfigured,
            Err(HelperConnectError::UnconfiguredHost(ref id)) if id == "ssh:devbox"
        ));
        assert!(c2.is_closed(), "unconfigured host must close cached helper");
    }

    struct UnusedSshRunner;
    impl SshRunner for UnusedSshRunner {
        fn run_command<'a>(
            &'a self,
            _alias: &'a str,
            _command: &'a str,
        ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
            Box::pin(async { Err(FleetError::Ssh("unused".into())) })
        }
        fn open_tunnel<'a>(
            &'a self,
            _alias: &'a str,
            _port: u16,
        ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
            Box::pin(async { Err(FleetError::Ssh("unused".into())) })
        }
    }

    #[tokio::test]
    async fn export_session_streams_raw_binary_to_local_exports_and_cleans_up_on_error() {
        use pt_host::{
            write_ready_marker, FrameWriter, BULK_CHUNK_BYTES, DEFAULT_STREAM_WINDOW_BYTES,
        };

        let out_dir = std::env::temp_dir().join(format!(
            "pt-helper-export-test-{}",
            Uuid::new_v4().simple()
        ));
        let binary_fixture: Vec<u8> = (0..150_000usize)
            .map(|i| match i {
                0 => 0x1F,
                1 => 0x8B,
                2 => 0x08,
                3 => 0x00,
                4 => 0xFF,
                _ => (i % 253) as u8,
            })
            .collect();
        let fixture_for_server = binary_fixture.clone();

        let (client_read, mut server_write) = tokio::io::duplex(256 * 1024);
        let (mut server_read, client_write) = tokio::io::duplex(256 * 1024);

        let server_task = tokio::spawn(async move {
            write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
                .await
                .unwrap();
            let (writer, _wh) = FrameWriter::spawn(server_write, MAX_FRAME_BYTES);
            while let Ok(Some(frame)) = read_frame(&mut server_read, MAX_FRAME_BYTES).await {
                if frame.kind != FrameKind::ControlRequest {
                    continue;
                }
                let req: ControlRequest = serde_json::from_slice(&frame.payload).unwrap();
                if let ControlRequest::ExportSessionStart {
                    stream_id,
                    session_id,
                    ..
                } = req
                {
                    let mut sender = writer
                        .open_outbound_stream(
                            stream_id,
                            DEFAULT_STREAM_WINDOW_BYTES,
                            BULK_CHUNK_BYTES,
                        )
                        .unwrap();
                    let _ = writer
                        .send_high(
                            Frame::json(
                                FrameKind::ControlResponse,
                                frame.id,
                                &ControlResponse::StreamStarted {
                                    stream_id,
                                    initial_window: DEFAULT_STREAM_WINDOW_BYTES,
                                },
                            )
                            .unwrap(),
                        )
                        .await;
                    if session_id == "sess-fail" {
                        sender.send_bytes(b"partial-bytes").await.unwrap();
                        sender
                            .fail(HelperWireError::Io {
                                message: "stream aborted mid-export".into(),
                            })
                            .unwrap();
                    } else {
                        for chunk in fixture_for_server.chunks(BULK_CHUNK_BYTES) {
                            sender.send_bytes(chunk).await.unwrap();
                        }
                        sender.finish(Vec::new()).unwrap();
                    }
                }
            }
        });

        let client = HelperClient::connect(client_read, client_write)
            .await
            .unwrap();
        let manager = Arc::new(HelperManager::new(
            Arc::new(UnusedSshRunner),
            StreamHub::new(),
        ));
        let cfg = SshHostConfig {
            alias: "devbox".to_string(),
            polytoken_bin: None,
            data_path: None,
            config_path: None,
        };
        manager
            .register_client("ssh:devbox", client, None, Some(cfg.clone()))
            .await;

        // 1. Success: writes exact binary bytes to out_dir/sess-ok.tar.gz.
        let saved = manager
            .export_session(
                "ssh:devbox",
                Some(&cfg),
                "sess-ok",
                ExportSessionFormat::Tar,
                &out_dir,
            )
            .await
            .expect("export_session should succeed");
        assert_eq!(saved, out_dir.join("sess-ok.tar.gz"));
        assert_eq!(std::fs::read(&saved).unwrap(), binary_fixture);

        // 2. Mid-stream failure: returns error and leaves no temp or partial file behind.
        let err = manager
            .export_session(
                "ssh:devbox",
                Some(&cfg),
                "sess-fail",
                ExportSessionFormat::Tar,
                &out_dir,
            )
            .await
            .expect_err("mid-stream export failure must error");
        assert!(err.to_string().contains("stream aborted mid-export"));
        assert!(!out_dir.join("sess-fail.tar.gz").exists());
        let leftover: Vec<_> = std::fs::read_dir(&out_dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(leftover, vec!["sess-ok.tar.gz".to_string()]);

        manager.shutdown_all();
        server_task.abort();
        let _ = std::fs::remove_dir_all(&out_dir);
    }

    // ========================================================================
    // R60 Watch Hardening Regression Tests
    // ========================================================================

    type WatchStartHandler = Arc<
        dyn Fn(
                usize,
                &str,
                &[String],
            ) -> Result<(String, bool, Option<Duration>), HelperWireError>
            + Send
            + Sync,
    >;
    type WatchUpdateHandler =
        Arc<dyn Fn(usize, &str, &[String]) -> Result<(), HelperWireError> + Send + Sync>;
    type StartedScopes = Arc<StdMutex<Vec<(usize, String, Vec<String>)>>>;

    struct WatchMockRunner {
        spawn_count: Arc<AtomicUsize>,
        spawn_gate: Arc<StdMutex<Option<Arc<tokio::sync::Notify>>>>,
        disconnect_txs: Arc<StdMutex<Vec<tokio::sync::oneshot::Sender<()>>>>,
        active_watchers: Arc<StdMutex<HashSet<String>>>,
        started_scopes: StartedScopes,
        on_start: WatchStartHandler,
        on_update: WatchUpdateHandler,
    }

    impl WatchMockRunner {
        fn new(on_start: WatchStartHandler, on_update: WatchUpdateHandler) -> Arc<Self> {
            Arc::new(Self {
                spawn_count: Arc::new(AtomicUsize::new(0)),
                spawn_gate: Arc::new(StdMutex::new(None)),
                disconnect_txs: Arc::new(StdMutex::new(Vec::new())),
                active_watchers: Arc::new(StdMutex::new(HashSet::new())),
                started_scopes: Arc::new(StdMutex::new(Vec::new())),
                on_start,
                on_update,
            })
        }

        fn force_disconnect_latest(&self) {
            if let Some(tx) = self.disconnect_txs.lock().unwrap().pop() {
                let _ = tx.send(());
            }
        }
    }

    impl SshRunner for WatchMockRunner {
        fn run_command<'a>(
            &'a self,
            _alias: &'a str,
            _script: &'a str,
        ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
            Box::pin(async {
                Ok(SshOutput {
                    status: Some(0),
                    stdout: String::new(),
                    stderr: String::new(),
                })
            })
        }

        fn open_tunnel<'a>(
            &'a self,
            alias: &'a str,
            _remote_port: u16,
        ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
            let alias = alias.to_string();
            Box::pin(async move { Err(FleetError::Ssh(format!("no tunnel ({alias})"))) })
        }

        fn spawn_exec_stream<'a>(
            &'a self,
            _alias: &'a str,
            _script: &'a str,
        ) -> BoxFuture<'a, Result<SshExecStream, FleetError>> {
            let idx = self.spawn_count.fetch_add(1, Ordering::SeqCst);
            let gate = self.spawn_gate.lock().unwrap().clone();
            let disconnect_txs = Arc::clone(&self.disconnect_txs);
            let active_watchers = Arc::clone(&self.active_watchers);
            let started_scopes = Arc::clone(&self.started_scopes);
            let on_start = Arc::clone(&self.on_start);
            let on_update = Arc::clone(&self.on_update);

            Box::pin(async move {
                if let Some(notify) = gate {
                    notify.notified().await;
                }
                let (client_read, mut server_write) = tokio::io::duplex(64 * 1024);
                let (mut server_read, client_write) = tokio::io::duplex(64 * 1024);
                let (disc_tx, mut disc_rx) = tokio::sync::oneshot::channel::<()>();
                disconnect_txs.lock().unwrap().push(disc_tx);

                tokio::spawn(async move {
                    let marker = format_ready_marker(HELPER_PROTOCOL_VERSION);
                    if server_write.write_all(marker.as_bytes()).await.is_err()
                        || server_write.flush().await.is_err()
                    {
                        return;
                    }

                    loop {
                        let frame = tokio::select! {
                            _ = &mut disc_rx => break,
                            res = read_frame(&mut server_read, MAX_FRAME_BYTES) => {
                                match res {
                                    Ok(Some(f)) => f,
                                    _ => break,
                                }
                            }
                        };
                        if frame.kind != FrameKind::ControlRequest {
                            continue;
                        }
                        let req: ControlRequest = match serde_json::from_slice(&frame.payload) {
                            Ok(r) => r,
                            Err(_) => break,
                        };
                        let mut disconnect_after_reply = false;
                        let res: Result<ControlResponse, HelperWireError> = match req {
                            ControlRequest::Hello { .. } => Ok(ControlResponse::Hello {
                                protocol_version: HELPER_PROTOCOL_VERSION,
                                pid: 2000 + idx as u32,
                                os: "linux".to_string(),
                                arch: "x86_64".to_string(),
                                home_dir: Some("/remote/home".to_string()),
                                config_root: None,
                            }),
                            ControlRequest::FsWatchStart { root, paths } => {
                                started_scopes.lock().unwrap().push((
                                    idx,
                                    root.clone(),
                                    paths.clone(),
                                ));
                                match (on_start)(idx, &root, &paths) {
                                    Ok((wid, disc_now, delay)) => {
                                        if let Some(d) = delay {
                                            tokio::time::sleep(d).await;
                                        }
                                        active_watchers.lock().unwrap().insert(wid.clone());
                                        disconnect_after_reply = disc_now;
                                        Ok(ControlResponse::FsWatch(FsWatchResponse {
                                            stream_name: format!("fs_watch:{wid}"),
                                            watch_id: wid,
                                        }))
                                    }
                                    Err(err) => Err(err),
                                }
                            }
                            ControlRequest::FsWatchUpdate { watch_id, paths } => {
                                (on_update)(idx, &watch_id, &paths).map(|()| ControlResponse::Ok)
                            }
                            ControlRequest::FsWatchStop { watch_id } => {
                                active_watchers.lock().unwrap().remove(&watch_id);
                                Ok(ControlResponse::Ok)
                            }
                            _ => Err(HelperWireError::Unsupported {
                                message: "unsupported in watch mock".to_string(),
                            }),
                        };
                        let reply = match res {
                            Ok(resp) => {
                                Frame::json(FrameKind::ControlResponse, frame.id, &resp).unwrap()
                            }
                            Err(err) => {
                                Frame::json(FrameKind::ControlError, frame.id, &err).unwrap()
                            }
                        };
                        if write_frame(&mut server_write, &reply, MAX_FRAME_BYTES)
                            .await
                            .is_err()
                            || server_write.flush().await.is_err()
                        {
                            break;
                        }
                        if disconnect_after_reply {
                            break;
                        }
                    }
                });

                Ok(SshExecStream::from_parts(
                    Box::new(client_read),
                    Box::new(client_write),
                ))
            })
        }
    }

    fn fast_watch_timeouts() -> HelperManagerTimeouts {
        HelperManagerTimeouts {
            connect: Duration::from_millis(500),
            rpc: Duration::from_millis(500),
            pty_close: REMOTE_PTY_CLOSE_TIMEOUT,
            pty_exit_resync_deadline: DEFAULT_PTY_EXIT_RESYNC_DEADLINE,
            reconnect_initial_backoff: Duration::from_millis(15),
            reconnect_max_backoff: Duration::from_millis(40),
            rearm_initial_backoff: Duration::from_millis(15),
            rearm_max_backoff: Duration::from_millis(40),
            rearm_max_retries: 2,
        }
    }

    #[tokio::test]
    async fn removed_host_drains_watches_blocks_reconnect_and_rejects_inflight_activation() {
        let next_wid = Arc::new(AtomicUsize::new(1));
        let next_wid_start = Arc::clone(&next_wid);
        let runner = WatchMockRunner::new(
            Arc::new(move |_idx, _root, _paths| {
                let id = next_wid_start.fetch_add(1, Ordering::SeqCst);
                Ok((format!("rwatch-{id}"), false, None))
            }),
            Arc::new(|_, _, _| Ok(())),
        );
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::with_timeouts(
            runner.clone(),
            streams.clone(),
            fast_watch_timeouts(),
        ));
        let cfg = host_cfg("devbox", None);
        mgr.sync_configured_hosts(std::slice::from_ref(&cfg)).await;

        let watch = mgr
            .watch_start("ssh:devbox", Some(&cfg), "/proj", &["src".into()])
            .await
            .expect("watch_start");
        let mut sub = streams.subscribe(&watch.stream_name);
        assert_eq!(runner.spawn_count.load(Ordering::SeqCst), 1);

        // Removing the host must close the helper, drain/close watches, and prevent any reconnect.
        mgr.sync_configured_hosts(&[]).await;
        assert_eq!(mgr.remote_watch_host(&watch.watch_id), None);
        match tokio::time::timeout(Duration::from_millis(300), sub.recv())
            .await
            .expect("stream close timeout")
        {
            Some(pt_bridge::StreamFrame::Closed { reason, .. }) => {
                assert_eq!(reason.as_deref(), Some("host_removed"));
            }
            other => panic!("expected Closed(host_removed), got {other:?}"),
        }

        // Wait well past reconnect backoff and verify zero post-removal SSH spawns occur.
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(
            runner.spawn_count.load(Ordering::SeqCst),
            1,
            "removed host must never receive automatic reconnect SSH attempts"
        );

        // Stale caller passing old config must be rejected without spawning SSH.
        let stale = mgr
            .watch_start("ssh:devbox", Some(&cfg), "/proj", &["src".into()])
            .await;
        assert!(matches!(stale, Err(WatcherError::UnsupportedRemote(_))));
        assert_eq!(runner.spawn_count.load(Ordering::SeqCst), 1);

        // Also verify in-flight connect_fresh is rejected if host is removed mid-connect.
        let cfg2 = host_cfg("devbox2", None);
        mgr.sync_configured_hosts(std::slice::from_ref(&cfg2))
            .await;
        let gate = Arc::new(tokio::sync::Notify::new());
        *runner.spawn_gate.lock().unwrap() = Some(Arc::clone(&gate));

        let mgr_inflight = Arc::clone(&mgr);
        let cfg2_inflight = cfg2.clone();
        let inflight_task = tokio::spawn(async move {
            mgr_inflight
                .watch_start("ssh:devbox2", Some(&cfg2_inflight), "/proj", &[])
                .await
        });

        // Wait until spawn_exec_stream has started, then remove devbox2 before releasing gate.
        tokio::time::timeout(Duration::from_secs(1), async {
            while runner.spawn_count.load(Ordering::SeqCst) < 2 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("inflight spawn started");

        *runner.spawn_gate.lock().unwrap() = None;
        let sync_task = {
            let mgr_sync = Arc::clone(&mgr);
            tokio::spawn(async move {
                mgr_sync.sync_configured_hosts(&[]).await;
            })
        };
        // Give sync_configured_hosts a tick to update configured_hosts before unblocking connect.
        tokio::time::sleep(Duration::from_millis(15)).await;
        gate.notify_waiters();

        let inflight_res = inflight_task.await.unwrap();
        sync_task.await.unwrap();
        assert!(
            matches!(inflight_res, Err(WatcherError::UnsupportedRemote(_))),
            "in-flight watch_start for removed host must be rejected, got {inflight_res:?}"
        );
        assert!(!mgr.has_active_watches("ssh:devbox2"));
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert_eq!(runner.spawn_count.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn watch_start_immediate_disconnect_never_strands_dead_watch() {
        let next_wid = Arc::new(AtomicUsize::new(1));
        let next_wid_start = Arc::clone(&next_wid);
        let runner = WatchMockRunner::new(
            Arc::new(move |idx, _root, _paths| {
                let id = next_wid_start.fetch_add(1, Ordering::SeqCst);
                // Helper #0 replies to FsWatchStart and disconnects immediately!
                let disconnect_immediately = idx == 0;
                Ok((format!("rwatch-{id}"), disconnect_immediately, None))
            }),
            Arc::new(|_, _, _| Ok(())),
        );
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::with_timeouts(
            runner.clone(),
            streams.clone(),
            fast_watch_timeouts(),
        ));
        let cfg = host_cfg("devbox", None);

        let watch = mgr
            .watch_start("ssh:devbox", Some(&cfg), "/proj", &["src".into()])
            .await
            .expect("watch_start should succeed even on immediate post-reply disconnect");
        let mut sub = streams.subscribe(&watch.stream_name);

        // Even though helper #0 disconnected immediately after replying, the watch MUST
        // trigger reconnect to helper #1, re-arm, and emit Rescan.
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(frame) = sub.recv().await {
                if let pt_bridge::StreamFrame::Json { data, .. } = frame {
                    if let Ok(ev) = serde_json::from_value::<FsWatchEvent>(data) {
                        if ev.kind == FsWatchEventKind::Rescan {
                            return;
                        }
                    }
                }
            }
            panic!("watch stream closed unexpectedly instead of reconnecting");
        })
        .await
        .expect("watch_start must never strand a dead watch without reconnect");
        assert!(runner.spawn_count.load(Ordering::SeqCst) >= 2);
        assert!(
            runner
                .started_scopes
                .lock()
                .unwrap()
                .iter()
                .any(|(idx, root, _)| *idx >= 1 && root == "/proj"),
            "expected watch to re-arm on helper #1"
        );

        // Stopping the watch must clean up the re-armed watcher on helper #1.
        mgr.watch_stop(&watch.watch_id).await.expect("watch_stop");
        assert_eq!(mgr.remote_watch_host(&watch.watch_id), None);
        assert!(
            !runner.active_watchers.lock().unwrap().contains("rwatch-2"),
            "watch_stop must stop the re-armed remote watcher on helper #1"
        );
    }

    #[tokio::test]
    async fn rejected_watch_update_does_not_poison_reconnect_scope() {
        let next_wid = Arc::new(AtomicUsize::new(1));
        let next_wid_start = Arc::clone(&next_wid);
        let runner = WatchMockRunner::new(
            Arc::new(move |_idx, _root, _paths| {
                let id = next_wid_start.fetch_add(1, Ordering::SeqCst);
                Ok((format!("rwatch-{id}"), false, None))
            }),
            Arc::new(|_idx, _wid, paths| {
                if paths.iter().any(|p| p.contains("..")) {
                    Err(HelperWireError::PathOutsideRoot {
                        message: "path escapes root".to_string(),
                    })
                } else {
                    Ok(())
                }
            }),
        );
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::with_timeouts(
            runner.clone(),
            streams.clone(),
            fast_watch_timeouts(),
        ));
        let cfg = host_cfg("devbox", None);

        let watch = mgr
            .watch_start("ssh:devbox", Some(&cfg), "/proj", &["src".into()])
            .await
            .expect("watch_start");
        let mut sub = streams.subscribe(&watch.stream_name);

        // Accepted update commits ["lib"].
        mgr.watch_update(&watch.watch_id, Some(&cfg), &["lib".into()])
            .await
            .expect("valid watch_update");

        // Rejected update must fail and MUST NOT overwrite the committed ["lib"] scope.
        let err = mgr
            .watch_update(&watch.watch_id, Some(&cfg), &["../outside".into()])
            .await
            .expect_err("out-of-root update must be rejected");
        assert!(matches!(err, WatcherError::PathOutsideRoot(_)));

        // Force disconnect and wait for reconnect + Rescan.
        runner.force_disconnect_latest();
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(frame) = sub.recv().await {
                if let pt_bridge::StreamFrame::Json { data, .. } = frame {
                    if let Ok(ev) = serde_json::from_value::<FsWatchEvent>(data) {
                        if ev.kind == FsWatchEventKind::Rescan {
                            return;
                        }
                    }
                }
            }
            panic!("stream closed unexpectedly");
        })
        .await
        .expect("rescan after reconnect");

        // Reconnect must re-arm with ["lib"], NOT ["../outside"].
        let scopes = runner.started_scopes.lock().unwrap().clone();
        let rearmed = scopes
            .iter()
            .find(|(idx, _, _)| *idx == 1)
            .expect("expected re-arm on helper #1");
        assert_eq!(rearmed.2, vec!["lib".to_string()]);
    }

    #[tokio::test]
    async fn rearm_retries_transient_failure_then_rescans_and_cleans_up_permanent_failure() {
        let transient_failures = Arc::new(AtomicUsize::new(0));
        let gone_attempts = Arc::new(AtomicUsize::new(0));
        let next_wid = Arc::new(AtomicUsize::new(1));

        let tf = Arc::clone(&transient_failures);
        let ga = Arc::clone(&gone_attempts);
        let nw = Arc::clone(&next_wid);

        let runner = WatchMockRunner::new(
            Arc::new(move |idx, root, _paths| {
                if idx >= 1 {
                    if root == "/proj/transient" {
                        let prev = tf.fetch_add(1, Ordering::SeqCst);
                        if prev < 2 {
                            return Err(HelperWireError::NotFound {
                                message: "mount temporarily unavailable".to_string(),
                            });
                        }
                    } else if root == "/proj/permanent" {
                        return Err(HelperWireError::NotADirectory {
                            message: "root replaced by file".to_string(),
                        });
                    } else if root == "/proj/exhausted" {
                        ga.fetch_add(1, Ordering::SeqCst);
                        return Err(HelperWireError::NotFound {
                            message: "permanently deleted".to_string(),
                        });
                    }
                }
                let id = nw.fetch_add(1, Ordering::SeqCst);
                Ok((format!("rwatch-{id}"), false, None))
            }),
            Arc::new(|_, _, _| Ok(())),
        );
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::with_timeouts(
            runner.clone(),
            streams.clone(),
            fast_watch_timeouts(),
        ));
        let cfg = host_cfg("devbox", None);

        let w_transient = mgr
            .watch_start("ssh:devbox", Some(&cfg), "/proj/transient", &[])
            .await
            .expect("start transient");
        let w_permanent = mgr
            .watch_start("ssh:devbox", Some(&cfg), "/proj/permanent", &[])
            .await
            .expect("start permanent");
        let w_exhausted = mgr
            .watch_start("ssh:devbox", Some(&cfg), "/proj/exhausted", &[])
            .await
            .expect("start exhausted");

        let mut sub_transient = streams.subscribe(&w_transient.stream_name);
        let mut sub_permanent = streams.subscribe(&w_permanent.stream_name);
        let mut sub_exhausted = streams.subscribe(&w_exhausted.stream_name);

        // Force helper disconnect so all three watches go through re-arm on helper #1.
        runner.force_disconnect_latest();

        // 1. Transient failure must recover on retry and emit Rescan.
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(frame) = sub_transient.recv().await {
                if let pt_bridge::StreamFrame::Json { data, .. } = frame {
                    if let Ok(ev) = serde_json::from_value::<FsWatchEvent>(data) {
                        if ev.kind == FsWatchEventKind::Rescan {
                            return;
                        }
                    }
                }
            }
            panic!("transient watch stream closed instead of recovering");
        })
        .await
        .expect("transient watch should recover and emit Rescan");
        assert_eq!(transient_failures.load(Ordering::SeqCst), 3);
        assert_eq!(
            mgr.remote_watch_host(&w_transient.watch_id).as_deref(),
            Some("ssh:devbox")
        );

        // 2. Permanent failure must immediately remove watch and close stream with error.
        match tokio::time::timeout(Duration::from_secs(2), sub_permanent.recv())
            .await
            .expect("permanent watch close timeout")
        {
            Some(pt_bridge::StreamFrame::Closed {
                reason: Some(reason),
                ..
            }) => {
                assert!(
                    reason.contains("rearm_failed") && reason.contains("root replaced by file"),
                    "expected inspectable rearm_failed error, got {reason:?}"
                );
            }
            other => panic!("expected Closed(rearm_failed), got {other:?}"),
        }
        assert_eq!(mgr.remote_watch_host(&w_permanent.watch_id), None);

        // 3. Exhausted transient retries must remove watch and close stream with error.
        match tokio::time::timeout(Duration::from_secs(2), sub_exhausted.recv())
            .await
            .expect("exhausted watch close timeout")
        {
            Some(pt_bridge::StreamFrame::Closed {
                reason: Some(reason),
                ..
            }) => {
                assert!(
                    reason.contains("rearm_failed") && reason.contains("permanently deleted"),
                    "expected inspectable rearm_failed error, got {reason:?}"
                );
            }
            other => panic!("expected Closed(rearm_failed), got {other:?}"),
        }
        assert_eq!(gone_attempts.load(Ordering::SeqCst), 3); // initial + 2 retries
        assert_eq!(mgr.remote_watch_host(&w_exhausted.watch_id), None);
    }

    #[tokio::test]
    async fn concurrent_recovery_watch_updates_never_leak_remote_watchers() {
        let next_wid = Arc::new(AtomicUsize::new(1));
        let start_calls = Arc::new(AtomicUsize::new(0));
        let nw = Arc::clone(&next_wid);
        let sc = Arc::clone(&start_calls);

        let runner = WatchMockRunner::new(
            Arc::new(move |_idx, _root, _paths| {
                let n = sc.fetch_add(1, Ordering::SeqCst);
                let id = nw.fetch_add(1, Ordering::SeqCst);
                // Add a small delay during recovery starts so unserialized concurrent
                // watch_update calls would overlap and both issue FsWatchStart.
                let delay = if n >= 1 {
                    Some(Duration::from_millis(30))
                } else {
                    None
                };
                Ok((format!("rwatch-{id}"), false, delay))
            }),
            Arc::new(|_, _, _| Ok(())),
        );
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::with_timeouts(
            runner.clone(),
            streams.clone(),
            fast_watch_timeouts(),
        ));
        let cfg = host_cfg("devbox", None);

        let watch = mgr
            .watch_start("ssh:devbox", Some(&cfg), "/proj", &["a".into()])
            .await
            .expect("watch_start");
        assert_eq!(start_calls.load(Ordering::SeqCst), 1);

        // Simulate missing remote watch ID (e.g. after a failed re-arm) while helper is live.
        runner.active_watchers.lock().unwrap().clear();
        mgr.clear_remote_watch_ids("ssh:devbox");

        // Race two concurrent recovery updates on the same local watch.
        let paths_b = vec!["b".to_string()];
        let paths_c = vec!["c".to_string()];
        let (r1, r2) = tokio::join!(
            mgr.watch_update(&watch.watch_id, Some(&cfg), &paths_b),
            mgr.watch_update(&watch.watch_id, Some(&cfg), &paths_c),
        );
        r1.expect("first concurrent update");
        r2.expect("second concurrent update");

        // Serialization guarantees only ONE recovery FsWatchStart (total starts == 2:
        // 1 initial + 1 recovery; the second update used FsWatchUpdate).
        assert_eq!(
            start_calls.load(Ordering::SeqCst),
            2,
            "concurrent recovery updates must issue only one FsWatchStart"
        );
        assert_eq!(
            runner.active_watchers.lock().unwrap().len(),
            1,
            "exactly one remote watcher must remain active"
        );

        // Stopping the watch must clean up all remote watchers with zero leaks.
        mgr.watch_stop(&watch.watch_id).await.expect("watch_stop");
        assert!(
            runner.active_watchers.lock().unwrap().is_empty(),
            "watch_stop must leave zero leaked remote watchers"
        );
    }

    // ========================================================================
    // R61 Review Hardening Regression Tests (#5, #7, #8, #9, #14)
    // ========================================================================

    #[tokio::test]
    async fn removing_or_modifying_host_drops_queued_prompts_without_stale_connections_or_eviction() {
        use pt_bridge::AppendPromptHistoryResponse;

        struct PromptHistoryMockRunner {
            spawn_count: Arc<AtomicUsize>,
            appended_prompts: Arc<StdMutex<Vec<(usize, String)>>>,
            first_append_gate: Arc<tokio::sync::Notify>,
            first_append_entered: Arc<tokio::sync::Notify>,
            block_first_append: Arc<AtomicBool>,
        }

        impl SshRunner for PromptHistoryMockRunner {
            fn run_command<'a>(
                &'a self,
                _alias: &'a str,
                _script: &'a str,
            ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
                Box::pin(async {
                    Ok(SshOutput {
                        status: Some(0),
                        stdout: String::new(),
                        stderr: String::new(),
                    })
                })
            }

            fn open_tunnel<'a>(
                &'a self,
                alias: &'a str,
                _port: u16,
            ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
                let alias = alias.to_string();
                Box::pin(async move { Err(FleetError::Ssh(format!("no tunnel ({alias})"))) })
            }

            fn spawn_exec_stream<'a>(
                &'a self,
                _alias: &'a str,
                _script: &'a str,
            ) -> BoxFuture<'a, Result<SshExecStream, FleetError>> {
                let idx = self.spawn_count.fetch_add(1, Ordering::SeqCst);
                let appended = Arc::clone(&self.appended_prompts);
                let gate = Arc::clone(&self.first_append_gate);
                let entered = Arc::clone(&self.first_append_entered);
                let block_first = Arc::clone(&self.block_first_append);
                Box::pin(async move {
                    let (client_read, mut server_write) = tokio::io::duplex(64 * 1024);
                    let (mut server_read, client_write) = tokio::io::duplex(64 * 1024);
                    tokio::spawn(async move {
                        let marker = format_ready_marker(HELPER_PROTOCOL_VERSION);
                        if server_write.write_all(marker.as_bytes()).await.is_err()
                            || server_write.flush().await.is_err()
                        {
                            return;
                        }
                        while let Ok(Some(frame)) =
                            read_frame(&mut server_read, MAX_FRAME_BYTES).await
                        {
                            if frame.kind != FrameKind::ControlRequest {
                                continue;
                            }
                            let req: ControlRequest = match serde_json::from_slice(&frame.payload) {
                                Ok(r) => r,
                                Err(_) => break,
                            };
                            let resp = match req {
                                ControlRequest::Hello { .. } => ControlResponse::Hello {
                                    protocol_version: HELPER_PROTOCOL_VERSION,
                                    pid: 3000 + idx as u32,
                                    os: "linux".to_string(),
                                    arch: "x86_64".to_string(),
                                    home_dir: Some("/remote/home".to_string()),
                                    config_root: None,
                                },
                                ControlRequest::Ping { nonce } => ControlResponse::Pong { nonce },
                                ControlRequest::PromptHistoryAppend { prompt, .. } => {
                                    if block_first.swap(false, Ordering::SeqCst) {
                                        entered.notify_waiters();
                                        gate.notified().await;
                                    }
                                    appended.lock().unwrap().push((idx, prompt));
                                    ControlResponse::PromptHistoryAppend(
                                        AppendPromptHistoryResponse {
                                            appended: true,
                                            read_only: false,
                                            notice: None,
                                        },
                                    )
                                }
                                _ => continue,
                            };
                            let reply =
                                Frame::json(FrameKind::ControlResponse, frame.id, &resp).unwrap();
                            if write_frame(&mut server_write, &reply, MAX_FRAME_BYTES)
                                .await
                                .is_err()
                                || server_write.flush().await.is_err()
                            {
                                break;
                            }
                        }
                    });
                    Ok(SshExecStream::from_parts(
                        Box::new(client_read),
                        Box::new(client_write),
                    ))
                })
            }
        }

        let runner = Arc::new(PromptHistoryMockRunner {
            spawn_count: Arc::new(AtomicUsize::new(0)),
            appended_prompts: Arc::new(StdMutex::new(Vec::new())),
            first_append_gate: Arc::new(tokio::sync::Notify::new()),
            first_append_entered: Arc::new(tokio::sync::Notify::new()),
            block_first_append: Arc::new(AtomicBool::new(true)),
        });
        let mgr = Arc::new(HelperManager::with_timeouts(
            runner.clone(),
            StreamHub::new(),
            fast_watch_timeouts(),
        ));

        let cfg_v1 = host_cfg("devbox", Some("/data/v1"));
        let cfg_v2 = host_cfg("devbox", Some("/data/v2"));
        mgr.sync_configured_hosts(std::slice::from_ref(&cfg_v1))
            .await;

        // 1. Host removal case: enqueue first prompt (blocks in-flight), then enqueue a
        // private prompt behind it, then remove the host.
        mgr.record_accepted_remote(
            "ssh:devbox".to_string(),
            Some(cfg_v1.clone()),
            "/proj".to_string(),
            "in-flight-prompt".to_string(),
        );
        tokio::time::timeout(
            Duration::from_secs(2),
            runner.first_append_entered.notified(),
        )
        .await
        .expect("first append entered");

        mgr.record_accepted_remote(
            "ssh:devbox".to_string(),
            Some(cfg_v1.clone()),
            "/proj".to_string(),
            "private-after-removal".to_string(),
        );
        assert_eq!(runner.spawn_count.load(Ordering::SeqCst), 1);

        // Remove host while second prompt is queued in the channel.
        mgr.sync_configured_hosts(&[]).await;
        runner.first_append_gate.notify_waiters();
        tokio::time::sleep(Duration::from_millis(80)).await;

        assert_eq!(
            runner.spawn_count.load(Ordering::SeqCst),
            1,
            "removed host must trigger zero post-removal SSH connections"
        );
        assert!(
            !runner
                .appended_prompts
                .lock()
                .unwrap()
                .iter()
                .any(|(_, p)| p == "private-after-removal"),
            "queued prompt for removed host must never be transmitted"
        );

        // 2. Host config change case: configure v1, block an append, queue a stale v1
        // prompt, switch to v2, connect a live v2 client, then unblock the old worker.
        runner.block_first_append.store(true, Ordering::SeqCst);
        mgr.sync_configured_hosts(std::slice::from_ref(&cfg_v1))
            .await;

        mgr.record_accepted_remote(
            "ssh:devbox".to_string(),
            Some(cfg_v1.clone()),
            "/proj".to_string(),
            "v1-in-flight".to_string(),
        );
        tokio::time::timeout(
            Duration::from_secs(2),
            runner.first_append_entered.notified(),
        )
        .await
        .expect("v1 append entered");

        mgr.record_accepted_remote(
            "ssh:devbox".to_string(),
            Some(cfg_v1.clone()),
            "/proj".to_string(),
            "stale-v1-secret".to_string(),
        );

        // Modify host config to v2 and establish a fresh v2 client.
        mgr.sync_configured_hosts(std::slice::from_ref(&cfg_v2))
            .await;
        let v2_client = mgr
            .get_or_connect("ssh:devbox", Some(&cfg_v2))
            .await
            .expect("connect v2");
        let spawns_after_v2 = runner.spawn_count.load(Ordering::SeqCst);

        // Release the blocked v1 task so the queued stale-v1-secret item is drained.
        runner.first_append_gate.notify_waiters();
        tokio::time::sleep(Duration::from_millis(80)).await;

        assert!(
            !v2_client.is_closed(),
            "stale v1 prompt worker must NEVER evict the newer v2 client"
        );
        assert_eq!(v2_client.ping(7).await.expect("v2 client still healthy"), 7);
        assert_eq!(
            runner.spawn_count.load(Ordering::SeqCst),
            spawns_after_v2,
            "stale v1 prompt must not trigger any reconnect"
        );
        assert!(
            !runner
                .appended_prompts
                .lock()
                .unwrap()
                .iter()
                .any(|(_, p)| p == "stale-v1-secret"),
            "stale v1 prompt must never be sent to v2 host"
        );

        mgr.shutdown_all();
    }

    #[tokio::test]
    async fn remote_pty_close_surfaces_timeout_and_rejection_and_succeeds_on_retry() {
        use pt_host::{write_ready_marker, FrameWriter, WireTerminalInfo};

        let (client_read, mut server_write) = tokio::io::duplex(64 * 1024);
        let (mut server_read, client_write) = tokio::io::duplex(64 * 1024);
        let close_attempts = Arc::new(AtomicUsize::new(0));
        let close_attempts_srv = Arc::clone(&close_attempts);

        let server_task = tokio::spawn(async move {
            write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
                .await
                .unwrap();
            let (writer, _wh) = FrameWriter::spawn(server_write, MAX_FRAME_BYTES);
            while let Ok(Some(frame)) = read_frame(&mut server_read, MAX_FRAME_BYTES).await {
                if frame.kind != FrameKind::ControlRequest {
                    continue;
                }
                let req: ControlRequest = serde_json::from_slice(&frame.payload).unwrap();
                match req {
                    ControlRequest::PtySpawn { .. } => {
                        let resp = ControlResponse::PtySpawned {
                            terminal: WireTerminalInfo {
                                terminal_id: "term-retry-1".to_string(),
                                stream_name: "terminal:term-retry-1".to_string(),
                                cwd: "/proj".to_string(),
                                cols: 80,
                                rows: 24,
                                alive: true,
                            },
                            pid: Some(4242),
                        };
                        let _ = writer
                            .send_high(
                                Frame::json(FrameKind::ControlResponse, frame.id, &resp).unwrap(),
                            )
                            .await;
                    }
                    ControlRequest::PtyClose { .. } => {
                        let attempt = close_attempts_srv.fetch_add(1, Ordering::SeqCst);
                        match attempt {
                            0 => {
                                // Attempt 0: stall past pty_close timeout without replying.
                            }
                            1 => {
                                // Attempt 1: explicit rejection from helper.
                                let err = HelperWireError::Io {
                                    message: "temporary EBUSY killing pty".to_string(),
                                };
                                let _ = writer
                                    .send_high(
                                        Frame::json(FrameKind::ControlError, frame.id, &err)
                                            .unwrap(),
                                    )
                                    .await;
                            }
                            _ => {
                                // Attempt 2: succeed cleanly.
                                let _ = writer
                                    .send_high(
                                        Frame::json(
                                            FrameKind::ControlResponse,
                                            frame.id,
                                            &ControlResponse::Ok,
                                        )
                                        .unwrap(),
                                    )
                                    .await;
                            }
                        }
                    }
                    _ => {}
                }
            }
        });

        let client = HelperClient::connect(client_read, client_write)
            .await
            .unwrap();
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::with_timeouts(
            Arc::new(UnusedSshRunner),
            streams.clone(),
            HelperManagerTimeouts {
                pty_close: Duration::from_millis(60),
                ..HelperManagerTimeouts::default()
            },
        ));
        let cfg = host_cfg("devbox", None);
        mgr.register_client("ssh:devbox", client, None, Some(cfg.clone()))
            .await;

        let info = mgr
            .pty_create("ssh:devbox", Some(&cfg), "sess-1", "/proj", None, None, None)
            .await
            .expect("pty_create");
        assert_eq!(info.terminal_id, "term-retry-1");
        assert!(mgr.has_remote_pty("term-retry-1"));
        let mut sub = streams.subscribe(&info.stream_name);

        // 1. Timeout must surface an explicit error, keep the full entry listed,
        //    keep the stream alive, and keep the terminal retryable.
        let err1 = mgr
            .remote_pty_close("term-retry-1")
            .await
            .expect_err("timed-out PtyClose must return error");
        assert!(
            err1.to_string().contains("timed out"),
            "expected timeout error, got {err1:?}"
        );
        assert!(
            mgr.has_remote_pty("term-retry-1"),
            "timed-out terminal must remain tracked for retry"
        );
        assert_eq!(
            mgr.remote_pty_list("sess-1").len(),
            1,
            "timed-out terminal must remain in session listing"
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(25), sub.recv())
                .await
                .is_err(),
            "failed close must NOT close the live terminal stream"
        );

        // 2. Explicit rejection must surface an error, keep the full entry listed,
        //    keep the stream alive, and keep the terminal retryable.
        let err2 = mgr
            .remote_pty_close("term-retry-1")
            .await
            .expect_err("rejected PtyClose must return error");
        assert!(
            err2.to_string().contains("temporary EBUSY"),
            "expected rejection error, got {err2:?}"
        );
        assert!(
            mgr.has_remote_pty("term-retry-1"),
            "rejected terminal must remain tracked for retry"
        );
        assert_eq!(
            mgr.remote_pty_list("sess-1").len(),
            1,
            "rejected terminal must remain in session listing"
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(25), sub.recv())
                .await
                .is_err(),
            "rejected close must NOT close the live terminal stream"
        );

        // 3. Retry on the same generation succeeds, removes the entry, and closes the stream.
        mgr.remote_pty_close("term-retry-1")
            .await
            .expect("retry on same generation should succeed");
        assert!(
            !mgr.has_remote_pty("term-retry-1"),
            "acknowledged close must remove terminal entry"
        );
        assert!(mgr.remote_pty_list("sess-1").is_empty());
        match tokio::time::timeout(Duration::from_secs(1), sub.recv())
            .await
            .expect("confirmed close must emit Closed on stream")
        {
            Some(pt_bridge::StreamFrame::Closed { reason, .. }) => {
                assert_eq!(reason.as_deref(), Some("closed"));
            }
            other => panic!("expected Closed(closed), got {other:?}"),
        }
        assert_eq!(close_attempts.load(Ordering::SeqCst), 3);

        mgr.shutdown_all();
        server_task.abort();
    }

    #[tokio::test]
    async fn failed_remote_pty_close_remains_included_in_archive_cleanup() {
        use pt_host::{write_ready_marker, FrameWriter, WireTerminalInfo};

        let (client_read, mut server_write) = tokio::io::duplex(64 * 1024);
        let (mut server_read, client_write) = tokio::io::duplex(64 * 1024);
        let close_attempts = Arc::new(AtomicUsize::new(0));
        let close_attempts_srv = Arc::clone(&close_attempts);

        let server_task = tokio::spawn(async move {
            write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
                .await
                .unwrap();
            let (writer, _wh) = FrameWriter::spawn(server_write, MAX_FRAME_BYTES);
            while let Ok(Some(frame)) = read_frame(&mut server_read, MAX_FRAME_BYTES).await {
                if frame.kind != FrameKind::ControlRequest {
                    continue;
                }
                let req: ControlRequest = serde_json::from_slice(&frame.payload).unwrap();
                match req {
                    ControlRequest::PtySpawn { .. } => {
                        let resp = ControlResponse::PtySpawned {
                            terminal: WireTerminalInfo {
                                terminal_id: "term-arch-retry".to_string(),
                                stream_name: "terminal:term-arch-retry".to_string(),
                                cwd: "/proj".to_string(),
                                cols: 80,
                                rows: 24,
                                alive: true,
                            },
                            pid: Some(4343),
                        };
                        let _ = writer
                            .send_high(
                                Frame::json(FrameKind::ControlResponse, frame.id, &resp).unwrap(),
                            )
                            .await;
                    }
                    ControlRequest::PtyClose { .. } => {
                        let attempt = close_attempts_srv.fetch_add(1, Ordering::SeqCst);
                        if attempt == 0 {
                            let err = HelperWireError::Io {
                                message: "temporary EBUSY".to_string(),
                            };
                            let _ = writer
                                .send_high(
                                    Frame::json(FrameKind::ControlError, frame.id, &err).unwrap(),
                                )
                                .await;
                        } else {
                            let _ = writer
                                .send_high(
                                    Frame::json(
                                        FrameKind::ControlResponse,
                                        frame.id,
                                        &ControlResponse::Ok,
                                    )
                                    .unwrap(),
                                )
                                .await;
                        }
                    }
                    _ => {}
                }
            }
        });

        let client = HelperClient::connect(client_read, client_write)
            .await
            .unwrap();
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::new(
            Arc::new(UnusedSshRunner),
            streams.clone(),
        ));
        let cfg = host_cfg("devbox", None);
        mgr.register_client("ssh:devbox", client, None, Some(cfg.clone()))
            .await;

        let info = mgr
            .pty_create(
                "ssh:devbox",
                Some(&cfg),
                "sess-arch",
                "/proj",
                None,
                None,
                None,
            )
            .await
            .expect("pty_create");
        let mut sub = streams.subscribe(&info.stream_name);

        // First close fails; entry must remain live and owned by sess-arch.
        mgr.remote_pty_close("term-arch-retry")
            .await
            .expect_err("first close should fail");
        assert_eq!(mgr.remote_pty_list("sess-arch").len(), 1);

        // Archiving sess-arch must fence and terminate the still-running PTY.
        let archived = mgr.fence_archive_session("sess-arch");
        let closed_count = archived.terminate().await;
        assert_eq!(closed_count, 1, "archive cleanup must capture still-running PTY");
        assert!(!mgr.has_remote_pty("term-arch-retry"));
        assert!(mgr.remote_pty_list("sess-arch").is_empty());
        assert_eq!(close_attempts.load(Ordering::SeqCst), 2);
        match tokio::time::timeout(Duration::from_secs(1), sub.recv())
            .await
            .expect("archive terminate must close stream")
        {
            Some(pt_bridge::StreamFrame::Closed { reason, .. }) => {
                assert_eq!(reason.as_deref(), Some("session_archived"));
            }
            other => panic!("expected Closed(session_archived), got {other:?}"),
        }

        mgr.shutdown_all();
        server_task.abort();
    }

    #[tokio::test]
    async fn late_pty_output_and_exit_after_close_or_archive_do_not_recreate_entries() {
        let streams = StreamHub::new();
        let reg = Arc::new(RemotePtyRegistry::new(streams.clone()));

        let info1 = TerminalInfo {
            terminal_id: "term-close-1".to_string(),
            stream_name: "terminal:term-close-1".to_string(),
            cwd: "/proj".to_string(),
            cols: 80,
            rows: 24,
            alive: true,
        };
        reg.register_terminal("ssh:devbox", 1, "sess-a", info1, Some(100), 0)
            .unwrap();
        let _ = reg.begin_close("term-close-1").unwrap();
        reg.complete_close("term-close-1", 1, "closed");

        // Late events after close must NOT recreate the entry (even if another spawn is pending).
        let _spawn_guard = reg.begin_spawn("ssh:devbox", 1);
        assert!(!reg.on_pty_output("ssh:devbox", 1, "term-close-1", 2, b"late output"));
        reg.on_pty_exit("ssh:devbox", 1, "term-close-1", Some(0));
        assert!(
            !reg.state.lock().unwrap().terminals.contains_key("term-close-1"),
            "late events after close must never recreate registry entry"
        );
        drop(_spawn_guard);

        // Archive session and verify late events after archive do not recreate entries.
        let info2 = TerminalInfo {
            terminal_id: "term-arch-1".to_string(),
            stream_name: "terminal:term-arch-1".to_string(),
            cwd: "/proj".to_string(),
            cols: 80,
            rows: 24,
            alive: true,
        };
        reg.register_terminal("ssh:devbox", 1, "sess-b", info2, Some(101), 0)
            .unwrap();
        let fenced = reg.fence_archive_session("sess-b");
        assert_eq!(fenced.len(), 1);

        assert!(!reg.on_pty_output("ssh:devbox", 1, "term-arch-1", 3, b"late archive output"));
        reg.on_pty_exit("ssh:devbox", 1, "term-arch-1", Some(1));
        assert!(
            !reg.state.lock().unwrap().terminals.contains_key("term-arch-1"),
            "late events after archive must never recreate registry entry"
        );

        // Unknown terminal when no spawn is pending must also be ignored.
        assert!(!reg.on_pty_output("ssh:devbox", 1, "term-unknown", 1, b"stray"));
        reg.on_pty_exit("ssh:devbox", 1, "term-unknown", Some(0));
        assert!(reg.state.lock().unwrap().terminals.is_empty());
    }

    #[tokio::test]
    async fn pty_overflow_seq_gap_and_lag_trigger_attach_resync_and_catch_missed_exit() {
        use pt_host::{
            write_ready_marker, FrameWriter, WireTerminalAttachResponse, WireTerminalInfo,
        };

        let (client_read, mut server_write) = tokio::io::duplex(256 * 1024);
        let (mut server_read, client_write) = tokio::io::duplex(256 * 1024);

        let attach_calls = Arc::new(AtomicUsize::new(0));
        let attach_calls_srv = Arc::clone(&attach_calls);
        let (trigger_tx, mut trigger_rx) = mpsc::unbounded_channel::<&'static str>();

        let server_task = tokio::spawn(async move {
            write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
                .await
                .unwrap();
            let (writer, _wh) = FrameWriter::spawn(server_write, MAX_FRAME_BYTES);
            let writer_events = writer.clone();
            tokio::spawn(async move {
                while let Some(cmd) = trigger_rx.recv().await {
                    match cmd {
                        "seq_gap" => {
                            // Send seq 1 then seq 5 (gap of 3 frames).
                            for (seq, data) in [(1u64, b"first".as_slice()), (5u64, b"fifth")] {
                                let ev = HelperEvent::PtyOutput {
                                    terminal_id: "term-resync-1".to_string(),
                                    seq,
                                    data_base64: BASE64.encode(data),
                                };
                                let _ = writer_events
                                    .send_high(Frame::json(FrameKind::Event, 0, &ev).unwrap())
                                    .await;
                            }
                        }
                        "overflow_dead" => {
                            let ev = HelperEvent::PtyOverflow {
                                terminal_id: "term-resync-1".to_string(),
                                seq: 10,
                                dropped: 5,
                            };
                            let _ = writer_events
                                .send_high(Frame::json(FrameKind::Event, 0, &ev).unwrap())
                                .await;
                        }
                        _ => {}
                    }
                }
            });

            while let Ok(Some(frame)) = read_frame(&mut server_read, MAX_FRAME_BYTES).await {
                if frame.kind != FrameKind::ControlRequest {
                    continue;
                }
                let req: ControlRequest = serde_json::from_slice(&frame.payload).unwrap();
                match req {
                    ControlRequest::PtySpawn { .. } => {
                        let resp = ControlResponse::PtySpawned {
                            terminal: WireTerminalInfo {
                                terminal_id: "term-resync-1".to_string(),
                                stream_name: "terminal:term-resync-1".to_string(),
                                cwd: "/proj".to_string(),
                                cols: 80,
                                rows: 24,
                                alive: true,
                            },
                            pid: Some(5555),
                        };
                        let _ = writer
                            .send_high(
                                Frame::json(FrameKind::ControlResponse, frame.id, &resp).unwrap(),
                            )
                            .await;
                    }
                    ControlRequest::PtyAttach { terminal_id } => {
                        let n = attach_calls_srv.fetch_add(1, Ordering::SeqCst);
                        let (alive, snapshot, seq) = if n == 0 {
                            // First resync (after sequence gap): still alive, authoritative scrollback.
                            (true, b"first|2|3|4|fifth".as_slice(), 5u64)
                        } else {
                            // Second resync (after PtyOverflow): process died during the burst!
                            (false, b"first|2|3|4|fifth|final-line".as_slice(), 10u64)
                        };
                        let resp = ControlResponse::PtyAttach(WireTerminalAttachResponse {
                            terminal: WireTerminalInfo {
                                terminal_id,
                                stream_name: "terminal:term-resync-1".to_string(),
                                cwd: "/proj".to_string(),
                                cols: 80,
                                rows: 24,
                                alive,
                            },
                            scrollback_base64: BASE64.encode(snapshot),
                            scrollback_seq: seq,
                        });
                        let _ = writer
                            .send_high(
                                Frame::json(FrameKind::ControlResponse, frame.id, &resp).unwrap(),
                            )
                            .await;
                    }
                    _ => {}
                }
            }
        });

        let client = HelperClient::connect(client_read, client_write)
            .await
            .unwrap();
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::new(
            Arc::new(UnusedSshRunner),
            streams.clone(),
        ));
        let cfg = host_cfg("devbox", None);
        mgr.register_client("ssh:devbox", client, None, Some(cfg.clone()))
            .await;

        let info = mgr
            .pty_create("ssh:devbox", Some(&cfg), "sess-r", "/proj", None, None, None)
            .await
            .expect("pty_create");
        let mut sub = streams.subscribe(&info.stream_name);

        // 1. Sequence gap triggers PtyAttach resync and repairs scrollback.
        trigger_tx.send("seq_gap").unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let attached = mgr.remote_pty_attach("term-resync-1").unwrap();
                let decoded = BASE64.decode(&attached.scrollback_base64).unwrap();
                if decoded == b"first|2|3|4|fifth" {
                    assert!(attached.terminal.alive);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("sequence gap must trigger PtyAttach scrollback resync");
        assert!(attach_calls.load(Ordering::SeqCst) >= 1);

        // 2. PtyOverflow triggers PtyAttach resync and catches missed exit (alive -> false + stream EOF).
        trigger_tx.send("overflow_dead").unwrap();
        let mut saw_overflow = false;
        let mut saw_closed = false;
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(frame) = sub.recv().await {
                match frame {
                    pt_bridge::StreamFrame::Overflow { .. } => saw_overflow = true,
                    pt_bridge::StreamFrame::Closed { reason, .. } => {
                        assert_eq!(reason.as_deref(), Some("eof"));
                        saw_closed = true;
                        break;
                    }
                    _ => {}
                }
            }
        })
        .await
        .expect("PtyOverflow resync must catch missed exit and close local stream");
        assert!(saw_overflow);
        assert!(saw_closed);

        let final_attach = mgr.remote_pty_attach("term-resync-1").unwrap();
        assert!(!final_attach.terminal.alive);
        assert_eq!(
            BASE64.decode(&final_attach.scrollback_base64).unwrap(),
            b"first|2|3|4|fifth|final-line"
        );

        mgr.shutdown_all();
        server_task.abort();
    }

    #[tokio::test]
    async fn permanent_reconnect_error_drains_watches_and_closes_streams_with_error() {
        struct PermanentReconnectRunner {
            spawn_count: Arc<AtomicUsize>,
            disconnect_tx: Arc<StdMutex<Option<tokio::sync::oneshot::Sender<()>>>>,
        }

        impl SshRunner for PermanentReconnectRunner {
            fn run_command<'a>(
                &'a self,
                _alias: &'a str,
                _script: &'a str,
            ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
                Box::pin(async {
                    Ok(SshOutput {
                        status: Some(0),
                        stdout: String::new(),
                        stderr: String::new(),
                    })
                })
            }

            fn open_tunnel<'a>(
                &'a self,
                alias: &'a str,
                _port: u16,
            ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
                let alias = alias.to_string();
                Box::pin(async move { Err(FleetError::Ssh(format!("no tunnel ({alias})"))) })
            }

            fn spawn_exec_stream<'a>(
                &'a self,
                _alias: &'a str,
                _script: &'a str,
            ) -> BoxFuture<'a, Result<SshExecStream, FleetError>> {
                let idx = self.spawn_count.fetch_add(1, Ordering::SeqCst);
                let disconnect_tx = Arc::clone(&self.disconnect_tx);
                Box::pin(async move {
                    let (client_read, mut server_write) = tokio::io::duplex(64 * 1024);
                    let (mut server_read, client_write) = tokio::io::duplex(64 * 1024);
                    if idx >= 1 {
                        // Reconnect attempt fails with permanent ProtocolMismatch!
                        tokio::spawn(async move {
                            let bad_marker = format_ready_marker(HELPER_PROTOCOL_VERSION + 99);
                            let _ = server_write.write_all(bad_marker.as_bytes()).await;
                            let _ = server_write.flush().await;
                        });
                    } else {
                        let (disc_tx, mut disc_rx) = tokio::sync::oneshot::channel::<()>();
                        *disconnect_tx.lock().unwrap() = Some(disc_tx);
                        tokio::spawn(async move {
                            let marker = format_ready_marker(HELPER_PROTOCOL_VERSION);
                            if server_write.write_all(marker.as_bytes()).await.is_err()
                                || server_write.flush().await.is_err()
                            {
                                return;
                            }
                            loop {
                                let frame = tokio::select! {
                                    _ = &mut disc_rx => break,
                                    res = read_frame(&mut server_read, MAX_FRAME_BYTES) => {
                                        match res {
                                            Ok(Some(f)) => f,
                                            _ => break,
                                        }
                                    }
                                };
                                if frame.kind != FrameKind::ControlRequest {
                                    continue;
                                }
                                let req: ControlRequest =
                                    serde_json::from_slice(&frame.payload).unwrap();
                                let resp = match req {
                                    ControlRequest::Hello { .. } => ControlResponse::Hello {
                                        protocol_version: HELPER_PROTOCOL_VERSION,
                                        pid: 6000,
                                        os: "linux".to_string(),
                                        arch: "x86_64".to_string(),
                                        home_dir: Some("/remote/home".to_string()),
                                        config_root: None,
                                    },
                                    ControlRequest::FsWatchStart { .. } => {
                                        ControlResponse::FsWatch(FsWatchResponse {
                                            watch_id: "rwatch-perm-1".to_string(),
                                            stream_name: "fs_watch:rwatch-perm-1".to_string(),
                                        })
                                    }
                                    _ => continue,
                                };
                                let reply =
                                    Frame::json(FrameKind::ControlResponse, frame.id, &resp)
                                        .unwrap();
                                if write_frame(&mut server_write, &reply, MAX_FRAME_BYTES)
                                    .await
                                    .is_err()
                                    || server_write.flush().await.is_err()
                                {
                                    break;
                                }
                            }
                        });
                    }
                    Ok(SshExecStream::from_parts(
                        Box::new(client_read),
                        Box::new(client_write),
                    ))
                })
            }
        }

        let disconnect_tx = Arc::new(StdMutex::new(None));
        let runner = Arc::new(PermanentReconnectRunner {
            spawn_count: Arc::new(AtomicUsize::new(0)),
            disconnect_tx: Arc::clone(&disconnect_tx),
        });
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::with_timeouts(
            runner.clone(),
            streams.clone(),
            fast_watch_timeouts(),
        ));
        let cfg = host_cfg("devbox", None);

        let watch = mgr
            .watch_start("ssh:devbox", Some(&cfg), "/proj", &["src".into()])
            .await
            .expect("watch_start");
        let mut sub = streams.subscribe(&watch.stream_name);
        assert_eq!(
            mgr.remote_watch_host(&watch.watch_id).as_deref(),
            Some("ssh:devbox")
        );

        // Force disconnect; reconnect #1 hits ProtocolMismatch (permanent error).
        if let Some(tx) = disconnect_tx.lock().unwrap().take() {
            let _ = tx.send(());
        }

        match tokio::time::timeout(Duration::from_secs(2), sub.recv())
            .await
            .expect("watch stream must close on permanent reconnect error")
        {
            Some(pt_bridge::StreamFrame::Closed {
                reason: Some(reason),
                ..
            }) => {
                assert!(
                    reason.contains("reconnect_failed") && reason.contains("protocol mismatch"),
                    "expected inspectable reconnect_failed protocol mismatch reason, got {reason:?}"
                );
            }
            other => panic!("expected Closed(reconnect_failed), got {other:?}"),
        }
        assert_eq!(
            mgr.remote_watch_host(&watch.watch_id),
            None,
            "permanent reconnect error must drain active watches"
        );
        assert!(!mgr.has_active_watches("ssh:devbox"));

        mgr.shutdown_all();
    }

    #[tokio::test]
    async fn resync_preserves_newer_output_and_notifies_live_subscribers() {
        let streams = StreamHub::new();
        let reg = Arc::new(RemotePtyRegistry::new(streams.clone()));

        // Direction 1: snapshot behind pump (seq 4 arrives while PtyAttach for gap at seq 3 is in flight).
        let info = TerminalInfo {
            terminal_id: "term-sync-1".to_string(),
            stream_name: "terminal:term-sync-1".to_string(),
            cwd: "/proj".to_string(),
            cols: 80,
            rows: 24,
            alive: true,
        };
        reg.register_terminal("ssh:devbox", 1, "sess-sync", info.clone(), Some(700), 0)
            .unwrap();
        let mut sub = streams.subscribe(&info.stream_name);

        // Frame 1 arrives normally.
        assert!(!reg.on_pty_output("ssh:devbox", 1, "term-sync-1", 1, b"one|"));
        // Frame 3 arrives (gap of 1) -> triggers resync.
        assert!(reg.on_pty_output("ssh:devbox", 1, "term-sync-1", 3, b"three|"));
        assert!(reg.prepare_resync_pass("ssh:devbox", 1, "term-sync-1").is_some());

        // While PtyAttach is in flight, frame 4 arrives on the event pump.
        assert!(!reg.on_pty_output("ssh:devbox", 1, "term-sync-1", 4, b"four|"));

        // PtyAttach returns snapshot up to remote seq 3 (older than frame 4!).
        let needs_more = reg.apply_attach_resync(
            "ssh:devbox",
            1,
            "term-sync-1",
            info.clone(),
            b"one|two|three|",
            3,
        );
        assert!(!needs_more);

        // Reconciled scrollback must preserve frame 4 after the snapshot!
        let attached = reg.attach("term-sync-1").unwrap();
        assert_eq!(
            BASE64.decode(&attached.scrollback_base64).unwrap(),
            b"one|two|three|four|"
        );

        // Live subscriber must receive an Overflow notification at attached.scrollback_seq
        // so it knows to re-attach and replace its xterm buffer cleanly.
        let mut last_overflow_seq = None;
        while let Ok(Some(frame)) =
            tokio::time::timeout(Duration::from_millis(20), sub.recv()).await
        {
            if let pt_bridge::StreamFrame::Overflow { seq, .. } = frame {
                last_overflow_seq = Some(seq);
            }
        }
        assert_eq!(
            last_overflow_seq,
            Some(attached.scrollback_seq),
            "live subscriber must receive overflow resync notification at scrollback_seq boundary"
        );

        // Subsequent frame 5 arrives and appends cleanly with seq > attached.scrollback_seq.
        assert!(!reg.on_pty_output("ssh:devbox", 1, "term-sync-1", 5, b"five"));
        let attached2 = reg.attach("term-sync-1").unwrap();
        assert_eq!(
            BASE64.decode(&attached2.scrollback_base64).unwrap(),
            b"one|two|three|four|five"
        );
        match tokio::time::timeout(Duration::from_millis(100), sub.recv())
            .await
            .expect("frame 5 must arrive on live stream")
        {
            Some(pt_bridge::StreamFrame::Bytes { seq, data_base64 }) => {
                assert!(seq > attached.scrollback_seq);
                assert_eq!(BASE64.decode(&data_base64).unwrap(), b"five");
            }
            other => panic!("expected Bytes(five), got {other:?}"),
        }

        // Direction 2: snapshot leads the pump (snapshot is at seq 10 while pump was at seq 5).
        assert!(reg.on_pty_overflow("ssh:devbox", 1, "term-sync-1", 5, 2));
        assert!(reg.prepare_resync_pass("ssh:devbox", 1, "term-sync-1").is_some());
        let needs_more2 = reg.apply_attach_resync(
            "ssh:devbox",
            1,
            "term-sync-1",
            info,
            b"one|two|three|four|five|6..10|",
            10,
        );
        assert!(!needs_more2);
        let attached3 = reg.attach("term-sync-1").unwrap();
        assert_eq!(
            BASE64.decode(&attached3.scrollback_base64).unwrap(),
            b"one|two|three|four|five|6..10|"
        );

        // Live subscriber gets Overflow at attached3.scrollback_seq.
        let mut last_overflow_seq2 = None;
        while let Ok(Some(frame)) =
            tokio::time::timeout(Duration::from_millis(20), sub.recv()).await
        {
            if let pt_bridge::StreamFrame::Overflow { seq, .. } = frame {
                last_overflow_seq2 = Some(seq);
            }
        }
        assert_eq!(last_overflow_seq2, Some(attached3.scrollback_seq));

        // Covered frames (<= 10) are suppressed, and frame 11 is delivered cleanly.
        assert!(!reg.on_pty_output("ssh:devbox", 1, "term-sync-1", 8, b"stale8"));
        assert!(!reg.on_pty_output("ssh:devbox", 1, "term-sync-1", 10, b"stale10"));
        assert!(!reg.on_pty_output("ssh:devbox", 1, "term-sync-1", 11, b"eleven"));
        let attached4 = reg.attach("term-sync-1").unwrap();
        assert_eq!(
            BASE64.decode(&attached4.scrollback_base64).unwrap(),
            b"one|two|three|four|five|6..10|eleven"
        );
    }

    #[tokio::test]
    async fn broadcast_lag_during_pending_spawn_triggers_resync_and_catches_short_lived_exit() {
        use pt_host::{
            write_ready_marker, FrameWriter, WireTerminalAttachResponse, WireTerminalInfo,
        };

        // 1. Registry-level check: lag during pending spawn with NO early entry still requests resync.
        let streams_unit = StreamHub::new();
        let reg = Arc::new(RemotePtyRegistry::new(streams_unit));
        let pending = reg.begin_spawn("ssh:devbox", 1);
        let _ = reg.mark_host_ptys_for_resync("ssh:devbox", 1, 32);
        let info = TerminalInfo {
            terminal_id: "term-short-unit".to_string(),
            stream_name: "terminal:term-short-unit".to_string(),
            cwd: "/proj".to_string(),
            cols: 80,
            rows: 24,
            alive: true,
        };
        let (_, needs_resync) = reg
            .register_terminal(
                "ssh:devbox",
                1,
                "sess-lag",
                info,
                Some(801),
                pending.start_lag_gen(),
            )
            .unwrap();
        assert!(
            needs_resync,
            "lag during pending spawn must trigger immediate PtyAttach resync even with no early entry"
        );
        drop(pending);

        // 2. End-to-end HelperManager check: short-lived PTY exits while PtySpawn is in flight and
        //    broadcast lag occurs before register_terminal; resync catches alive=false and closes stream.
        let (client_read, mut server_write) = tokio::io::duplex(256 * 1024);
        let (mut server_read, client_write) = tokio::io::duplex(256 * 1024);

        let (spawn_seen_tx, spawn_seen_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_spawn_tx, release_spawn_rx) = tokio::sync::oneshot::channel::<()>();

        let server_task = tokio::spawn(async move {
            write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
                .await
                .unwrap();
            let (writer, _wh) = FrameWriter::spawn(server_write, MAX_FRAME_BYTES);
            let mut spawn_seen_tx = Some(spawn_seen_tx);
            let mut release_spawn_rx = Some(release_spawn_rx);

            while let Ok(Some(frame)) = read_frame(&mut server_read, MAX_FRAME_BYTES).await {
                if frame.kind != FrameKind::ControlRequest {
                    continue;
                }
                let req: ControlRequest = serde_json::from_slice(&frame.payload).unwrap();
                match req {
                    ControlRequest::PtySpawn { .. } => {
                        if let Some(tx) = spawn_seen_tx.take() {
                            let _ = tx.send(());
                        }
                        if let Some(rx) = release_spawn_rx.take() {
                            let _ = rx.await;
                        }
                        let resp = ControlResponse::PtySpawned {
                            terminal: WireTerminalInfo {
                                terminal_id: "term-short-e2e".to_string(),
                                stream_name: "terminal:term-short-e2e".to_string(),
                                cwd: "/proj".to_string(),
                                cols: 80,
                                rows: 24,
                                alive: true,
                            },
                            pid: Some(802),
                        };
                        let _ = writer
                            .send_high(
                                Frame::json(FrameKind::ControlResponse, frame.id, &resp).unwrap(),
                            )
                            .await;
                    }
                    ControlRequest::PtyAttach { terminal_id } => {
                        let resp = ControlResponse::PtyAttach(WireTerminalAttachResponse {
                            terminal: WireTerminalInfo {
                                terminal_id,
                                stream_name: "terminal:term-short-e2e".to_string(),
                                cwd: "/proj".to_string(),
                                cols: 80,
                                rows: 24,
                                alive: false,
                            },
                            scrollback_base64: BASE64.encode(b"quick-exit-output"),
                            scrollback_seq: 1,
                        });
                        let _ = writer
                            .send_high(
                                Frame::json(FrameKind::ControlResponse, frame.id, &resp).unwrap(),
                            )
                            .await;
                    }
                    _ => {}
                }
            }
        });

        let client = HelperClient::connect(client_read, client_write)
            .await
            .unwrap();
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::new(
            Arc::new(UnusedSshRunner),
            streams.clone(),
        ));
        let cfg = host_cfg("devbox", None);
        mgr.register_client("ssh:devbox", client, None, Some(cfg.clone()))
            .await;

        let mgr_spawn = Arc::clone(&mgr);
        let cfg_spawn = cfg.clone();
        let create_task = tokio::spawn(async move {
            mgr_spawn
                .pty_create(
                    "ssh:devbox",
                    Some(&cfg_spawn),
                    "sess-short",
                    "/proj",
                    None,
                    None,
                    None,
                )
                .await
        });

        // Wait until PtySpawn is in flight (PendingSpawnGuard is active).
        spawn_seen_rx.await.unwrap();
        // Simulate broadcast lag dropping the short-lived PTY's exit event while spawn is pending.
        let _ = mgr.remote_ptys.mark_host_ptys_for_resync("ssh:devbox", 1, 64);
        // Release PtySpawn response (still reporting alive=true from spawn time).
        release_spawn_tx.send(()).unwrap();

        let info = create_task.await.unwrap().expect("pty_create");
        assert_eq!(info.terminal_id, "term-short-e2e");

        // Resync triggered on registration must observe alive=false and recover output.
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let attached = mgr.remote_pty_attach("term-short-e2e").unwrap();
                if !attached.terminal.alive {
                    assert_eq!(
                        BASE64.decode(&attached.scrollback_base64).unwrap(),
                        b"quick-exit-output"
                    );
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("resync after lag during pending spawn must catch short-lived PTY exit");

        mgr.shutdown_all();
        server_task.abort();
    }

    #[tokio::test]
    async fn late_attach_resync_after_exit_preserves_buffered_final_output() {
        let streams = StreamHub::new();
        let reg = Arc::new(RemotePtyRegistry::new(streams.clone()));
        let info = TerminalInfo {
            terminal_id: "term-late-exit".to_string(),
            stream_name: "terminal:term-late-exit".to_string(),
            cwd: "/proj".to_string(),
            cols: 80,
            rows: 24,
            alive: true,
        };
        reg.register_terminal("ssh:devbox", 1, "sess-late-exit", info.clone(), Some(901), 0)
            .unwrap();

        // Frame 1 arrives normally.
        assert!(!reg.on_pty_output("ssh:devbox", 1, "term-late-exit", 1, b"one|"));
        // Frame 3 arrives (gap at 2) -> triggers resync.
        assert!(reg.on_pty_output("ssh:devbox", 1, "term-late-exit", 3, b"three|"));
        assert!(reg.prepare_resync_pass("ssh:devbox", 1, "term-late-exit").is_some());

        // Ordering: helper captured snapshot N=3, then output N+1=4 and exit arrive
        // BEFORE the late PtyAttach response for snapshot N=3.
        assert!(!reg.on_pty_output("ssh:devbox", 1, "term-late-exit", 4, b"four-final|"));
        reg.on_pty_exit("ssh:devbox", 1, "term-late-exit", Some(0));

        // Late PtyAttach response arrives with snapshot N=3 (older than N+1=4).
        let needs_more = reg.apply_attach_resync(
            "ssh:devbox",
            1,
            "term-late-exit",
            info,
            b"one|two|three|",
            3,
        );
        assert!(!needs_more);

        // Subsequent attach must see alive=false AND all bytes through N+1=4 preserved.
        let attached = reg.attach("term-late-exit").unwrap();
        assert!(!attached.terminal.alive);
        assert_eq!(
            BASE64.decode(&attached.scrollback_base64).unwrap(),
            b"one|two|three|four-final|",
            "late snapshot N after exit must merge buffered output N+1 instead of rolling back"
        );
    }

    #[tokio::test]
    async fn dead_resync_snapshot_emits_overflow_before_eof_for_reattached_subscriber() {
        let streams = StreamHub::new();
        let reg = Arc::new(RemotePtyRegistry::new(streams.clone()));
        let info = TerminalInfo {
            terminal_id: "term-dead-repair".to_string(),
            stream_name: "terminal:term-dead-repair".to_string(),
            cwd: "/proj".to_string(),
            cols: 80,
            rows: 24,
            alive: true,
        };
        reg.register_terminal(
            "ssh:devbox",
            1,
            "sess-dead-repair",
            info.clone(),
            Some(902),
            0,
        )
        .unwrap();

        // Initial output arrives before lag.
        assert!(!reg.on_pty_output("ssh:devbox", 1, "term-dead-repair", 1, b"early|"));
        // Lag drops final output and exit -> triggers resync.
        let to_resync = reg.mark_host_ptys_for_resync("ssh:devbox", 1, 16);
        assert_eq!(to_resync, vec!["term-dead-repair".to_string()]);

        // Subscriber completes its first reattach BEFORE the helper snapshot arrives,
        // observing stale pre-repair scrollback and alive=true.
        let first_attach = reg.attach("term-dead-repair").unwrap();
        assert!(first_attach.terminal.alive);
        assert_eq!(
            BASE64.decode(&first_attach.scrollback_base64).unwrap(),
            b"early|"
        );
        let mut sub = streams.subscribe(&info.stream_name);

        // Now the helper snapshot arrives reporting alive=false with the repaired final output.
        assert!(reg.prepare_resync_pass("ssh:devbox", 1, "term-dead-repair").is_some());
        let mut dead_info = info;
        dead_info.alive = false;
        let needs_more = reg.apply_attach_resync(
            "ssh:devbox",
            1,
            "term-dead-repair",
            dead_info,
            b"early|final-before-exit|",
            5,
        );
        assert!(!needs_more);

        // Subscriber MUST receive the repair Overflow signal BEFORE Closed (EOF).
        let frame1 = tokio::time::timeout(Duration::from_millis(200), sub.recv())
            .await
            .expect("overflow frame must arrive")
            .expect("stream open for overflow");
        let overflow_seq = match frame1 {
            pt_bridge::StreamFrame::Overflow { seq, .. } => {
                assert!(
                    seq > first_attach.scrollback_seq,
                    "repair overflow seq must advance past first reattach scrollback_seq"
                );
                seq
            }
            other => panic!("expected Overflow repair signal before Closed, got {other:?}"),
        };

        let frame2 = tokio::time::timeout(Duration::from_millis(200), sub.recv())
            .await
            .expect("closed frame must arrive")
            .expect("stream delivers closed frame");
        match frame2 {
            pt_bridge::StreamFrame::Closed { seq, reason } => {
                assert!(seq > overflow_seq);
                assert_eq!(reason.as_deref(), Some("eof"));
            }
            other => panic!("expected Closed after Overflow, got {other:?}"),
        }

        // Reattaching on that repair signal returns alive=false and the repaired bytes.
        let repaired_attach = reg.attach("term-dead-repair").unwrap();
        assert!(!repaired_attach.terminal.alive);
        assert_eq!(repaired_attach.scrollback_seq, overflow_seq);
        assert_eq!(
            BASE64.decode(&repaired_attach.scrollback_base64).unwrap(),
            b"early|final-before-exit|"
        );
    }

    #[tokio::test]
    async fn resync_retries_after_transient_too_many_in_flight_and_catches_dropped_exit() {
        use pt_host::{
            write_ready_marker, FrameWriter, HelperClientConfig, WireTerminalAttachResponse,
            WireTerminalInfo,
        };
        use std::sync::atomic::AtomicUsize;

        let (client_read, mut server_write) = tokio::io::duplex(256 * 1024);
        let (mut server_read, client_write) = tokio::io::duplex(256 * 1024);

        let (ping_seen_tx, ping_seen_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_ping_tx, release_ping_rx) = tokio::sync::oneshot::channel::<()>();
        let attach_count = Arc::new(AtomicUsize::new(0));
        let attach_count_server = Arc::clone(&attach_count);

        let server_task = tokio::spawn(async move {
            write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
                .await
                .unwrap();
            let (writer, _wh) = FrameWriter::spawn(server_write, MAX_FRAME_BYTES);
            let mut ping_seen_tx = Some(ping_seen_tx);
            let mut release_ping_rx = Some(release_ping_rx);

            while let Ok(Some(frame)) = read_frame(&mut server_read, MAX_FRAME_BYTES).await {
                if frame.kind != FrameKind::ControlRequest {
                    continue;
                }
                let req: ControlRequest = serde_json::from_slice(&frame.payload).unwrap();
                match req {
                    ControlRequest::Ping { nonce } => {
                        let writer_clone = writer.clone();
                        let frame_id = frame.id;
                        if let Some(tx) = ping_seen_tx.take() {
                            let _ = tx.send(());
                        }
                        if let Some(rx) = release_ping_rx.take() {
                            tokio::spawn(async move {
                                let _ = rx.await;
                                let resp = ControlResponse::Pong { nonce };
                                let _ = writer_clone
                                    .send_high(
                                        Frame::json(FrameKind::ControlResponse, frame_id, &resp)
                                            .unwrap(),
                                    )
                                    .await;
                            });
                        }
                    }
                    ControlRequest::PtyAttach { terminal_id } => {
                        attach_count_server.fetch_add(1, Ordering::SeqCst);
                        let resp = ControlResponse::PtyAttach(WireTerminalAttachResponse {
                            terminal: WireTerminalInfo {
                                terminal_id,
                                stream_name: "terminal:term-retry-tmif".to_string(),
                                cwd: "/proj".to_string(),
                                cols: 80,
                                rows: 24,
                                alive: false,
                            },
                            scrollback_base64: BASE64.encode(b"recovered-after-retry"),
                            scrollback_seq: 2,
                        });
                        let _ = writer
                            .send_high(
                                Frame::json(FrameKind::ControlResponse, frame.id, &resp).unwrap(),
                            )
                            .await;
                    }
                    _ => {}
                }
            }
        });

        let client = HelperClient::connect_with_config(
            client_read,
            client_write,
            HelperClientConfig {
                max_in_flight: 1,
                ..HelperClientConfig::default()
            },
        )
        .await
        .unwrap();
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::new(
            Arc::new(UnusedSshRunner),
            streams.clone(),
        ));
        let cfg = host_cfg("devbox", None);
        mgr.register_client("ssh:devbox", client.clone(), None, Some(cfg))
            .await;

        let info = TerminalInfo {
            terminal_id: "term-retry-tmif".to_string(),
            stream_name: "terminal:term-retry-tmif".to_string(),
            cwd: "/proj".to_string(),
            cols: 80,
            rows: 24,
            alive: true,
        };
        mgr.remote_ptys
            .register_terminal("ssh:devbox", 1, "sess-retry", info, Some(903), 0)
            .unwrap();

        // Occupy the single in-flight slot so the first PtyAttach attempt hits TooManyInFlight.
        let ping_req = client
            .start_request(ControlRequest::Ping { nonce: 1 })
            .await
            .unwrap();
        ping_seen_rx.await.unwrap();

        // Simulate lag dropping an early exit; trigger resync while the slot is full.
        let to_resync = mgr
            .remote_ptys
            .mark_host_ptys_for_resync("ssh:devbox", 1, 8);
        assert_eq!(to_resync, vec!["term-retry-tmif".to_string()]);
        mgr.spawn_remote_pty_resync("ssh:devbox", 1, "term-retry-tmif");

        // Give the worker a moment to hit TooManyInFlight and enter backoff.
        tokio::time::sleep(Duration::from_millis(25)).await;
        assert_eq!(
            attach_count.load(Ordering::SeqCst),
            0,
            "first PtyAttach attempt should have been rejected locally with TooManyInFlight"
        );
        assert!(
            mgr.remote_pty_attach("term-retry-tmif")
                .unwrap()
                .terminal
                .alive
        );

        // Release the occupied slot. No further PTY output arrives; the worker must retry on its own.
        release_ping_tx.send(()).unwrap();
        ping_req.wait().await.unwrap();

        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let attached = mgr.remote_pty_attach("term-retry-tmif").unwrap();
                if !attached.terminal.alive {
                    assert_eq!(
                        BASE64.decode(&attached.scrollback_base64).unwrap(),
                        b"recovered-after-retry"
                    );
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("resync worker must retry after TooManyInFlight and catch dropped exit");

        assert_eq!(attach_count.load(Ordering::SeqCst), 1);
        mgr.shutdown_all();
        server_task.abort();
    }

    #[tokio::test]
    async fn exit_before_attach_reply_defers_eof_until_repair_overflow_lands() {
        let streams = StreamHub::new();
        let reg = Arc::new(RemotePtyRegistry::new(streams.clone()));
        let info = TerminalInfo {
            terminal_id: "term-exit-defer".to_string(),
            stream_name: "terminal:term-exit-defer".to_string(),
            cwd: "/proj".to_string(),
            cols: 80,
            rows: 24,
            alive: true,
        };
        reg.register_terminal(
            "ssh:devbox",
            1,
            "sess-exit-defer",
            info.clone(),
            Some(904),
            0,
        )
        .unwrap();

        // Frame 1 arrives, then frame 3 arrives (gap at 2) -> triggers resync.
        assert!(!reg.on_pty_output("ssh:devbox", 1, "term-exit-defer", 1, b"one|"));
        assert!(reg.on_pty_output("ssh:devbox", 1, "term-exit-defer", 3, b"three|"));
        assert!(reg.prepare_resync_pass("ssh:devbox", 1, "term-exit-defer").is_some());

        // Subscriber reattaches early on the initial overflow, reading incomplete scrollback.
        let early_attach = reg.attach("term-exit-defer").unwrap();
        assert!(early_attach.terminal.alive);
        assert_eq!(
            BASE64.decode(&early_attach.scrollback_base64).unwrap(),
            b"one|three|"
        );
        let mut sub = streams.subscribe(&info.stream_name);

        // Frame 4 and nonzero PtyExit arrive BEFORE the in-flight PtyAttach reply.
        assert!(!reg.on_pty_output("ssh:devbox", 1, "term-exit-defer", 4, b"four-tail|"));
        reg.on_pty_exit("ssh:devbox", 1, "term-exit-defer", Some(7));

        // Subscriber receives frame 4 data, but EOF must still be deferred until repair lands.
        let data_frame = tokio::time::timeout(Duration::from_millis(200), sub.recv())
            .await
            .expect("frame 4 data must arrive")
            .expect("stream open");
        match data_frame {
            pt_bridge::StreamFrame::Bytes { data_base64, .. } => {
                assert_eq!(BASE64.decode(&data_base64).unwrap(), b"four-tail|");
            }
            other => panic!("expected Bytes frame for frame 4, got {other:?}"),
        }
        assert!(
            tokio::time::timeout(Duration::from_millis(30), sub.recv())
                .await
                .is_err(),
            "EOF must remain deferred while attach resync is in flight"
        );

        // Late PtyAttach reply lands with snapshot N=3 (captured before frame 4 & exit).
        let needs_more = reg.apply_attach_resync(
            "ssh:devbox",
            1,
            "term-exit-defer",
            info,
            b"one|two|three|",
            3,
        );
        assert!(!needs_more);

        // Subscriber MUST receive repair Overflow BEFORE Closed (EOF) with preserved exit code.
        let overflow_frame = tokio::time::timeout(Duration::from_millis(200), sub.recv())
            .await
            .expect("repair overflow must arrive")
            .expect("stream open for repair overflow");
        let overflow_seq = match overflow_frame {
            pt_bridge::StreamFrame::Overflow { seq, .. } => {
                assert!(seq > early_attach.scrollback_seq);
                seq
            }
            other => panic!("expected repair Overflow before Closed, got {other:?}"),
        };

        let closed_frame = tokio::time::timeout(Duration::from_millis(200), sub.recv())
            .await
            .expect("deferred closed frame must arrive")
            .expect("stream delivers closed frame");
        match closed_frame {
            pt_bridge::StreamFrame::Closed { seq, reason } => {
                assert!(seq > overflow_seq);
                assert_eq!(reason.as_deref(), Some("exit:7"));
            }
            other => panic!("expected Closed after Overflow, got {other:?}"),
        }

        // Reattaching on the repair overflow sees alive=false and merged scrollback.
        let repaired = reg.attach("term-exit-defer").unwrap();
        assert!(!repaired.terminal.alive);
        assert_eq!(repaired.scrollback_seq, overflow_seq);
        assert_eq!(
            BASE64.decode(&repaired.scrollback_base64).unwrap(),
            b"one|two|three|four-tail|"
        );
    }

    #[tokio::test]
    async fn exit_during_resync_backoff_completes_final_attach_and_emits_overflow_before_eof() {
        use pt_host::{
            write_ready_marker, FrameWriter, HelperClientConfig, WireTerminalAttachResponse,
            WireTerminalInfo,
        };
        use std::sync::atomic::AtomicUsize;

        let (client_read, mut server_write) = tokio::io::duplex(256 * 1024);
        let (mut server_read, client_write) = tokio::io::duplex(256 * 1024);

        let (ping_seen_tx, ping_seen_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_ping_tx, release_ping_rx) = tokio::sync::oneshot::channel::<()>();
        let attach_count = Arc::new(AtomicUsize::new(0));
        let attach_count_server = Arc::clone(&attach_count);

        let server_task = tokio::spawn(async move {
            write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
                .await
                .unwrap();
            let (writer, _wh) = FrameWriter::spawn(server_write, MAX_FRAME_BYTES);
            let mut ping_seen_tx = Some(ping_seen_tx);
            let mut release_ping_rx = Some(release_ping_rx);

            while let Ok(Some(frame)) = read_frame(&mut server_read, MAX_FRAME_BYTES).await {
                if frame.kind != FrameKind::ControlRequest {
                    continue;
                }
                let req: ControlRequest = serde_json::from_slice(&frame.payload).unwrap();
                match req {
                    ControlRequest::Ping { nonce } => {
                        let writer_clone = writer.clone();
                        let frame_id = frame.id;
                        if let Some(tx) = ping_seen_tx.take() {
                            let _ = tx.send(());
                        }
                        if let Some(rx) = release_ping_rx.take() {
                            tokio::spawn(async move {
                                let _ = rx.await;
                                let resp = ControlResponse::Pong { nonce };
                                let _ = writer_clone
                                    .send_high(
                                        Frame::json(FrameKind::ControlResponse, frame_id, &resp)
                                            .unwrap(),
                                    )
                                    .await;
                            });
                        }
                    }
                    ControlRequest::PtyAttach { terminal_id } => {
                        attach_count_server.fetch_add(1, Ordering::SeqCst);
                        let resp = ControlResponse::PtyAttach(WireTerminalAttachResponse {
                            terminal: WireTerminalInfo {
                                terminal_id,
                                stream_name: "terminal:term-exit-backoff".to_string(),
                                cwd: "/proj".to_string(),
                                cols: 80,
                                rows: 24,
                                alive: false,
                            },
                            scrollback_base64: BASE64.encode(b"one|two|three|"),
                            scrollback_seq: 3,
                        });
                        let _ = writer
                            .send_high(
                                Frame::json(FrameKind::ControlResponse, frame.id, &resp).unwrap(),
                            )
                            .await;
                    }
                    _ => {}
                }
            }
        });

        let client = HelperClient::connect_with_config(
            client_read,
            client_write,
            HelperClientConfig {
                max_in_flight: 1,
                ..HelperClientConfig::default()
            },
        )
        .await
        .unwrap();
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::new(
            Arc::new(UnusedSshRunner),
            streams.clone(),
        ));
        let cfg = host_cfg("devbox", None);
        mgr.register_client("ssh:devbox", client.clone(), None, Some(cfg))
            .await;

        let info = TerminalInfo {
            terminal_id: "term-exit-backoff".to_string(),
            stream_name: "terminal:term-exit-backoff".to_string(),
            cwd: "/proj".to_string(),
            cols: 80,
            rows: 24,
            alive: true,
        };
        mgr.remote_ptys
            .register_terminal("ssh:devbox", 1, "sess-exit-backoff", info.clone(), Some(905), 0)
            .unwrap();

        // Occupy the single in-flight slot so the first PtyAttach attempt hits TooManyInFlight.
        let ping_req = client
            .start_request(ControlRequest::Ping { nonce: 2 })
            .await
            .unwrap();
        ping_seen_rx.await.unwrap();

        // Frame 1 then frame 3 (gap at 2) triggers resync while slot is occupied.
        assert!(!mgr.remote_ptys.on_pty_output("ssh:devbox", 1, "term-exit-backoff", 1, b"one|"));
        assert!(mgr.remote_ptys.on_pty_output("ssh:devbox", 1, "term-exit-backoff", 3, b"three|"));
        mgr.spawn_remote_pty_resync("ssh:devbox", 1, "term-exit-backoff");

        // Early subscriber attaches before repair completes.
        let early_attach = mgr.remote_pty_attach("term-exit-backoff").unwrap();
        assert_eq!(
            BASE64.decode(&early_attach.scrollback_base64).unwrap(),
            b"one|three|"
        );
        let mut sub = streams.subscribe(&info.stream_name);

        // Wait for the first PtyAttach attempt to hit TooManyInFlight and enter backoff.
        tokio::time::sleep(Duration::from_millis(25)).await;
        assert_eq!(attach_count.load(Ordering::SeqCst), 0);

        // Deliver frame 4 and PtyExit DURING resync backoff, with no subsequent output.
        assert!(!mgr.remote_ptys.on_pty_output(
            "ssh:devbox",
            1,
            "term-exit-backoff",
            4,
            b"four-tail|",
        ));
        mgr.remote_ptys
            .on_pty_exit("ssh:devbox", 1, "term-exit-backoff", Some(9));

        // Drain frame 4 data; EOF must still be deferred.
        let data_frame = tokio::time::timeout(Duration::from_millis(200), sub.recv())
            .await
            .expect("frame 4 data must arrive")
            .expect("stream open");
        assert!(matches!(data_frame, pt_bridge::StreamFrame::Bytes { .. }));

        // Release the occupied slot with no further output; backoff retry must complete final attach.
        release_ping_tx.send(()).unwrap();
        ping_req.wait().await.unwrap();

        let overflow_frame = tokio::time::timeout(Duration::from_secs(2), sub.recv())
            .await
            .expect("repair overflow must arrive after backoff retry")
            .expect("stream open for repair overflow");
        let overflow_seq = match overflow_frame {
            pt_bridge::StreamFrame::Overflow { seq, .. } => {
                assert!(seq > early_attach.scrollback_seq);
                seq
            }
            other => panic!("expected repair Overflow before Closed, got {other:?}"),
        };

        let closed_frame = tokio::time::timeout(Duration::from_secs(2), sub.recv())
            .await
            .expect("deferred closed frame must arrive after repair overflow")
            .expect("stream delivers closed frame");
        match closed_frame {
            pt_bridge::StreamFrame::Closed { seq, reason } => {
                assert!(seq > overflow_seq);
                assert_eq!(reason.as_deref(), Some("exit:9"));
            }
            other => panic!("expected Closed after Overflow, got {other:?}"),
        }

        let final_attach = mgr.remote_pty_attach("term-exit-backoff").unwrap();
        assert!(!final_attach.terminal.alive);
        assert_eq!(final_attach.scrollback_seq, overflow_seq);
        assert_eq!(
            BASE64.decode(&final_attach.scrollback_base64).unwrap(),
            b"one|two|three|four-tail|"
        );
        assert_eq!(attach_count.load(Ordering::SeqCst), 1);

        mgr.shutdown_all();
        server_task.abort();
    }

    #[tokio::test]
    async fn exited_resync_flushes_deferred_eof_when_retries_exhausted() {
        use pt_host::{write_ready_marker, FrameWriter, HelperClientConfig};

        let (client_read, mut server_write) = tokio::io::duplex(256 * 1024);
        let (mut server_read, client_write) = tokio::io::duplex(256 * 1024);

        let (ping_seen_tx, ping_seen_rx) = tokio::sync::oneshot::channel::<()>();
        let (_hold_ping_tx, hold_ping_rx) = tokio::sync::oneshot::channel::<()>();

        let server_task = tokio::spawn(async move {
            write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
                .await
                .unwrap();
            let (_writer, _wh) = FrameWriter::spawn(server_write, MAX_FRAME_BYTES);
            let mut ping_seen_tx = Some(ping_seen_tx);
            let mut hold_ping_rx = Some(hold_ping_rx);

            while let Ok(Some(frame)) = read_frame(&mut server_read, MAX_FRAME_BYTES).await {
                if frame.kind != FrameKind::ControlRequest {
                    continue;
                }
                let req: ControlRequest = serde_json::from_slice(&frame.payload).unwrap();
                if matches!(req, ControlRequest::Ping { .. }) {
                    if let Some(tx) = ping_seen_tx.take() {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = hold_ping_rx.take() {
                        let _ = rx.await;
                    }
                }
            }
        });

        let client = HelperClient::connect_with_config(
            client_read,
            client_write,
            HelperClientConfig {
                max_in_flight: 1,
                ..HelperClientConfig::default()
            },
        )
        .await
        .unwrap();
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::new(
            Arc::new(UnusedSshRunner),
            streams.clone(),
        ));
        let cfg = host_cfg("devbox", None);
        mgr.register_client("ssh:devbox", client.clone(), None, Some(cfg))
            .await;

        let info = TerminalInfo {
            terminal_id: "term-exit-bounded".to_string(),
            stream_name: "terminal:term-exit-bounded".to_string(),
            cwd: "/proj".to_string(),
            cols: 80,
            rows: 24,
            alive: true,
        };
        mgr.remote_ptys
            .register_terminal(
                "ssh:devbox",
                1,
                "sess-exit-bounded",
                info.clone(),
                Some(906),
                0,
            )
            .unwrap();

        // Keep the single in-flight slot occupied indefinitely so all retries fail with TooManyInFlight.
        let _ping_req = client
            .start_request(ControlRequest::Ping { nonce: 3 })
            .await
            .unwrap();
        ping_seen_rx.await.unwrap();

        assert!(mgr.remote_ptys.on_pty_output(
            "ssh:devbox",
            1,
            "term-exit-bounded",
            2,
            b"gap|",
        ));
        let mut sub = streams.subscribe(&info.stream_name);
        mgr.spawn_remote_pty_resync("ssh:devbox", 1, "term-exit-bounded");
        mgr.remote_ptys
            .on_pty_exit("ssh:devbox", 1, "term-exit-bounded", Some(13));

        // Even though TooManyInFlight never clears, bounded retries must flush deferred EOF.
        let closed_frame = tokio::time::timeout(Duration::from_secs(4), sub.recv())
            .await
            .expect("bounded retry exhaustion must flush deferred EOF")
            .expect("stream delivers closed frame");
        match closed_frame {
            pt_bridge::StreamFrame::Closed { reason, .. } => {
                assert_eq!(reason.as_deref(), Some("exit:13"));
            }
            other => panic!("expected Closed after retry exhaustion, got {other:?}"),
        }

        mgr.shutdown_all();
        server_task.abort();
    }

    #[tokio::test]
    async fn second_overflow_during_non_retryable_attach_failure_does_not_hang_subsequent_exit() {
        use pt_host::{write_ready_marker, FrameWriter, HelperClientConfig};

        let (client_read, mut server_write) = tokio::io::duplex(256 * 1024);
        let (mut server_read, client_write) = tokio::io::duplex(256 * 1024);

        let (attach_seen_tx, attach_seen_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_attach_tx, release_attach_rx) = tokio::sync::oneshot::channel::<()>();

        let server_task = tokio::spawn(async move {
            write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
                .await
                .unwrap();
            let (writer, _wh) = FrameWriter::spawn(server_write, MAX_FRAME_BYTES);
            let mut attach_seen_tx = Some(attach_seen_tx);
            let mut release_attach_rx = Some(release_attach_rx);

            while let Ok(Some(frame)) = read_frame(&mut server_read, MAX_FRAME_BYTES).await {
                if frame.kind != FrameKind::ControlRequest {
                    continue;
                }
                let req: ControlRequest = serde_json::from_slice(&frame.payload).unwrap();
                if matches!(req, ControlRequest::PtyAttach { .. }) {
                    if let Some(tx) = attach_seen_tx.take() {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = release_attach_rx.take() {
                        let _ = rx.await;
                    }
                    let err = HelperWireError::InvalidArgument {
                        message: "simulated non-retryable attach error".to_string(),
                    };
                    let _ = writer
                        .send_high(Frame::json(FrameKind::ControlError, frame.id, &err).unwrap())
                        .await;
                }
            }
        });

        let client = HelperClient::connect_with_config(
            client_read,
            client_write,
            HelperClientConfig::default(),
        )
        .await
        .unwrap();
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::new(
            Arc::new(UnusedSshRunner),
            streams.clone(),
        ));
        let cfg = host_cfg("devbox", None);
        mgr.register_client("ssh:devbox", client, None, Some(cfg))
            .await;

        let info = TerminalInfo {
            terminal_id: "term-nonretry-exit".to_string(),
            stream_name: "terminal:term-nonretry-exit".to_string(),
            cwd: "/proj".to_string(),
            cols: 80,
            rows: 24,
            alive: true,
        };
        mgr.remote_ptys
            .register_terminal(
                "ssh:devbox",
                1,
                "sess-nonretry-exit",
                info.clone(),
                Some(907),
                0,
            )
            .unwrap();
        let mut sub = streams.subscribe(&info.stream_name);

        // Overflow #1 triggers a resync worker and sends PtyAttach.
        assert!(mgr.remote_ptys.on_pty_overflow(
            "ssh:devbox",
            1,
            "term-nonretry-exit",
            2,
            1,
        ));
        mgr.spawn_remote_pty_resync("ssh:devbox", 1, "term-nonretry-exit");
        attach_seen_rx.await.unwrap();

        // Overflow #2 arrives while PtyAttach is in flight, setting `resync_needed` again.
        assert!(!mgr.remote_ptys.on_pty_overflow(
            "ssh:devbox",
            1,
            "term-nonretry-exit",
            4,
            1,
        ));

        // Release the non-retryable error response and wait for the worker to exit.
        release_attach_tx.send(()).unwrap();
        tokio::time::sleep(Duration::from_millis(40)).await;

        // Drain the two overflow frames emitted while alive.
        for _ in 0..2 {
            let frame = tokio::time::timeout(Duration::from_millis(200), sub.recv())
                .await
                .expect("overflow frame must arrive")
                .expect("stream open");
            assert!(matches!(frame, pt_bridge::StreamFrame::Overflow { .. }));
        }

        // Subsequent PtyExit with no intervening output must promptly emit EOF instead of hanging.
        mgr.handle_remote_pty_exit("ssh:devbox", 1, "term-nonretry-exit", Some(5));
        let closed_frame = tokio::time::timeout(Duration::from_millis(200), sub.recv())
            .await
            .expect("EOF must be emitted immediately after non-retryable attach failure")
            .expect("stream delivers closed frame");
        match closed_frame {
            pt_bridge::StreamFrame::Closed { reason, .. } => {
                assert_eq!(reason.as_deref(), Some("exit:5"));
            }
            other => panic!("expected Closed frame, got {other:?}"),
        }

        mgr.shutdown_all();
        server_task.abort();
    }

    #[tokio::test]
    async fn deferred_exit_flushes_at_deadline_during_hung_attach_and_ignores_late_reply() {
        use pt_host::{
            write_ready_marker, FrameWriter, HelperClientConfig, WireTerminalAttachResponse,
            WireTerminalInfo,
        };

        let (client_read, mut server_write) = tokio::io::duplex(256 * 1024);
        let (mut server_read, client_write) = tokio::io::duplex(256 * 1024);

        let (attach_seen_tx, attach_seen_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_attach_tx, release_attach_rx) = tokio::sync::oneshot::channel::<()>();

        let server_task = tokio::spawn(async move {
            write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
                .await
                .unwrap();
            let (writer, _wh) = FrameWriter::spawn(server_write, MAX_FRAME_BYTES);
            let mut attach_seen_tx = Some(attach_seen_tx);
            let mut release_attach_rx = Some(release_attach_rx);

            while let Ok(Some(frame)) = read_frame(&mut server_read, MAX_FRAME_BYTES).await {
                if frame.kind != FrameKind::ControlRequest {
                    continue;
                }
                let req: ControlRequest = serde_json::from_slice(&frame.payload).unwrap();
                match req {
                    ControlRequest::PtyAttach { terminal_id } => {
                        let writer_clone = writer.clone();
                        let frame_id = frame.id;
                        if let Some(tx) = attach_seen_tx.take() {
                            let _ = tx.send(());
                        }
                        if let Some(rx) = release_attach_rx.take() {
                            tokio::spawn(async move {
                                let _ = rx.await;
                                let resp = ControlResponse::PtyAttach(WireTerminalAttachResponse {
                                    terminal: WireTerminalInfo {
                                        terminal_id,
                                        stream_name: "terminal:term-hung-attach".to_string(),
                                        cwd: "/proj".to_string(),
                                        cols: 80,
                                        rows: 24,
                                        alive: true,
                                    },
                                    scrollback_base64: BASE64.encode(b"late-snapshot-ignored"),
                                    scrollback_seq: 10,
                                });
                                let _ = writer_clone
                                    .send_high(
                                        Frame::json(FrameKind::ControlResponse, frame_id, &resp)
                                            .unwrap(),
                                    )
                                    .await;
                            });
                        }
                    }
                    ControlRequest::Ping { nonce } => {
                        let resp = ControlResponse::Pong { nonce };
                        let _ = writer
                            .send_high(
                                Frame::json(FrameKind::ControlResponse, frame.id, &resp).unwrap(),
                            )
                            .await;
                    }
                    _ => {}
                }
            }
        });

        // Keep the shared HelperClient's default 30s RPC timeout untouched.
        let client = HelperClient::connect_with_config(
            client_read,
            client_write,
            HelperClientConfig::default(),
        )
        .await
        .unwrap();
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::with_timeouts(
            Arc::new(UnusedSshRunner),
            streams.clone(),
            HelperManagerTimeouts {
                pty_exit_resync_deadline: Duration::from_millis(150),
                ..HelperManagerTimeouts::default()
            },
        ));
        let cfg = host_cfg("devbox", None);
        mgr.register_client("ssh:devbox", client.clone(), None, Some(cfg))
            .await;

        let info = TerminalInfo {
            terminal_id: "term-hung-attach".to_string(),
            stream_name: "terminal:term-hung-attach".to_string(),
            cwd: "/proj".to_string(),
            cols: 80,
            rows: 24,
            alive: true,
        };
        mgr.remote_ptys
            .register_terminal(
                "ssh:devbox",
                1,
                "sess-hung-attach",
                info.clone(),
                Some(908),
                0,
            )
            .unwrap();
        let mut sub = streams.subscribe(&info.stream_name);

        // Frame 1 then frame 3 (gap at 2) triggers a hung PtyAttach RPC.
        assert!(!mgr.remote_ptys.on_pty_output(
            "ssh:devbox",
            1,
            "term-hung-attach",
            1,
            b"one|",
        ));
        assert!(mgr.remote_ptys.on_pty_output(
            "ssh:devbox",
            1,
            "term-hung-attach",
            3,
            b"three|",
        ));
        mgr.spawn_remote_pty_resync("ssh:devbox", 1, "term-hung-attach");
        attach_seen_rx.await.unwrap();

        // Drain initial Bytes ("one|"), Overflow, and Bytes ("three|").
        for _ in 0..3 {
            let _ = tokio::time::timeout(Duration::from_millis(200), sub.recv())
                .await
                .expect("initial frame must arrive")
                .expect("stream open");
        }

        // Deliver PtyExit while PtyAttach is hung; EOF must flush right at the 150ms deadline.
        let exit_at = tokio::time::Instant::now();
        mgr.handle_remote_pty_exit("ssh:devbox", 1, "term-hung-attach", Some(17));

        let closed_frame = tokio::time::timeout(Duration::from_secs(1), sub.recv())
            .await
            .expect("deferred EOF must flush at deadline well before 30s RPC timeout")
            .expect("stream delivers closed frame");
        let elapsed = exit_at.elapsed();
        assert!(
            elapsed >= Duration::from_millis(100),
            "EOF should wait until the deferred exit deadline (elapsed={elapsed:?})"
        );
        match closed_frame {
            pt_bridge::StreamFrame::Closed { reason, .. } => {
                assert_eq!(reason.as_deref(), Some("exit:17"));
            }
            other => panic!("expected Closed at deadline, got {other:?}"),
        }

        // Shared HelperClient transport must remain open and usable.
        let pong = client
            .request(ControlRequest::Ping { nonce: 42 })
            .await
            .expect("shared HelperClient must not be closed by deferred-exit deadline");
        assert!(matches!(pong, ControlResponse::Pong { nonce: 42 }));

        // Release the late PtyAttach reply on the wire and also verify direct late apply is ignored.
        release_attach_tx.send(()).unwrap();
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(!mgr.remote_ptys.apply_attach_resync(
            "ssh:devbox",
            1,
            "term-hung-attach",
            info,
            b"late-snapshot-ignored",
            10,
        ));
        assert!(
            sub.recv().await.is_none(),
            "no post-EOF overflow or frame may be emitted after deadline expiry"
        );
        let final_attach = mgr.remote_pty_attach("term-hung-attach").unwrap();
        assert!(!final_attach.terminal.alive);
        assert_eq!(
            BASE64.decode(&final_attach.scrollback_base64).unwrap(),
            b"one|three|"
        );

        mgr.shutdown_all();
        server_task.abort();
    }

    #[tokio::test]
    async fn pty_exit_before_resync_subscribe_aborts_hung_attach_at_deadline_without_closing_client()
    {
        use pt_host::{write_ready_marker, FrameWriter, HelperClientConfig};

        let (client_read, mut server_write) = tokio::io::duplex(256 * 1024);
        let (mut server_read, client_write) = tokio::io::duplex(256 * 1024);

        let (attach_seen_tx, attach_seen_rx) = tokio::sync::oneshot::channel::<()>();

        let server_task = tokio::spawn(async move {
            write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
                .await
                .unwrap();
            let (writer, _wh) = FrameWriter::spawn(server_write, MAX_FRAME_BYTES);
            let mut attach_seen_tx = Some(attach_seen_tx);

            while let Ok(Some(frame)) = read_frame(&mut server_read, MAX_FRAME_BYTES).await {
                if frame.kind != FrameKind::ControlRequest {
                    continue;
                }
                let req: ControlRequest = serde_json::from_slice(&frame.payload).unwrap();
                match req {
                    ControlRequest::PtyAttach { .. } => {
                        // Deliberately withhold the PtyAttach reply past the client's
                        // request_timeout so an un-aborted RPC would close the transport.
                        if let Some(tx) = attach_seen_tx.take() {
                            let _ = tx.send(());
                        }
                    }
                    ControlRequest::Ping { nonce } => {
                        let resp = ControlResponse::Pong { nonce };
                        let _ = writer
                            .send_high(
                                Frame::json(FrameKind::ControlResponse, frame.id, &resp).unwrap(),
                            )
                            .await;
                    }
                    _ => {}
                }
            }
        });

        let client = HelperClient::connect_with_config(
            client_read,
            client_write,
            HelperClientConfig {
                request_timeout: Some(Duration::from_millis(250)),
                ..HelperClientConfig::default()
            },
        )
        .await
        .unwrap();
        let streams = StreamHub::new();
        let mgr = Arc::new(HelperManager::with_timeouts(
            Arc::new(UnusedSshRunner),
            streams.clone(),
            HelperManagerTimeouts {
                pty_exit_resync_deadline: Duration::from_millis(80),
                ..HelperManagerTimeouts::default()
            },
        ));
        let cfg = host_cfg("devbox", None);
        mgr.register_client("ssh:devbox", client.clone(), None, Some(cfg))
            .await;

        let info = TerminalInfo {
            terminal_id: "term-early-exit".to_string(),
            stream_name: "terminal:term-early-exit".to_string(),
            cwd: "/proj".to_string(),
            cols: 80,
            rows: 24,
            alive: true,
        };
        mgr.remote_ptys
            .register_terminal(
                "ssh:devbox",
                1,
                "sess-early-exit",
                info.clone(),
                Some(909),
                0,
            )
            .unwrap();
        let mut sub = streams.subscribe(&info.stream_name);

        // Schedule resync on sequence gap (1 -> 3), but do NOT spawn the resync worker yet.
        assert!(!mgr.remote_ptys.on_pty_output(
            "ssh:devbox",
            1,
            "term-early-exit",
            1,
            b"one|",
        ));
        assert!(mgr.remote_ptys.on_pty_output(
            "ssh:devbox",
            1,
            "term-early-exit",
            3,
            b"three|",
        ));

        // Deliver PtyExit while zero watch receivers exist (worker has not subscribed yet).
        mgr.handle_remote_pty_exit("ssh:devbox", 1, "term-early-exit", Some(23));

        // Now start the resync worker before the 80ms deadline expires.
        mgr.spawn_remote_pty_resync("ssh:devbox", 1, "term-early-exit");
        tokio::time::timeout(Duration::from_millis(200), attach_seen_rx)
            .await
            .expect("resync worker must issue PtyAttach before deadline")
            .expect("attach_seen channel open");

        // Drain initial Bytes ("one|"), Overflow, and Bytes ("three|").
        for _ in 0..3 {
            let _ = tokio::time::timeout(Duration::from_millis(200), sub.recv())
                .await
                .expect("initial frame must arrive")
                .expect("stream open");
        }

        // EOF must flush at the 80ms deadline.
        let closed_frame = tokio::time::timeout(Duration::from_millis(500), sub.recv())
            .await
            .expect("deferred EOF must flush at exit deadline")
            .expect("stream delivers closed frame");
        match closed_frame {
            pt_bridge::StreamFrame::Closed { reason, .. } => {
                assert_eq!(reason.as_deref(), Some("exit:23"));
            }
            other => panic!("expected Closed at deadline, got {other:?}"),
        }

        // Wait past the 250ms request_timeout: if the hung PtyAttach had NOT been aborted
        // at the 80ms exit deadline, HelperClient would time out and close the shared transport.
        tokio::time::sleep(Duration::from_millis(300)).await;

        let pong = client
            .request(ControlRequest::Ping { nonce: 99 })
            .await
            .expect("shared HelperClient must remain open after aborted hung PtyAttach");
        assert!(matches!(pong, ControlResponse::Pong { nonce: 99 }));

        mgr.shutdown_all();
        server_task.abort();
    }
}

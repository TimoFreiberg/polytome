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
    AppendPromptHistoryResponse, ArtifactEntry, FsWatchEvent, FsWatchEventKind, FsWatchResponse,
    PromptHistoryResponse, RpcError, SshHostConfig, TerminalAttachResponse, TerminalInfo,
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
const REMOTE_PTY_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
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
}

impl RemotePtyEntry {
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
    archived_sessions: HashSet<String>,
}

struct RemotePtyRegistry {
    streams: StreamHub,
    state: StdMutex<RemotePtyState>,
}

impl RemotePtyRegistry {
    fn new(streams: StreamHub) -> Self {
        Self {
            streams,
            state: StdMutex::new(RemotePtyState::default()),
        }
    }

    fn is_session_archived(&self, session_key: &str) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .archived_sessions
            .contains(session_key)
    }

    fn register_terminal(
        &self,
        host_id: &str,
        connection_gen: u64,
        session_key: &str,
        terminal: TerminalInfo,
        pid: Option<u32>,
    ) -> Result<TerminalInfo, PtyError> {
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
            return Ok(existing.info());
        }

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
        };
        let info = entry.info();
        state.terminals.insert(tid, entry);
        Ok(info)
    }

    fn on_pty_output(&self, host_id: &str, connection_gen: u64, terminal_id: &str, bytes: &[u8]) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = state
            .terminals
            .entry(terminal_id.to_string())
            .or_insert_with(|| RemotePtyEntry {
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
            });
        if entry.connection_gen != connection_gen {
            return;
        }
        if let Some(stats) =
            self.streams
                .push_terminal_bytes(&entry.stream_name, bytes, &entry.terminating)
        {
            entry.scrollback.push(bytes, stats.seq);
        }
    }

    fn on_pty_exit(
        &self,
        host_id: &str,
        connection_gen: u64,
        terminal_id: &str,
        exit_code: Option<i32>,
    ) {
        let reason = match exit_code {
            Some(0) | None => "eof".to_string(),
            Some(code) => format!("exit:{code}"),
        };
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = state
            .terminals
            .entry(terminal_id.to_string())
            .or_insert_with(|| RemotePtyEntry {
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
            });
        if entry.connection_gen != connection_gen {
            return;
        }
        entry.alive = false;
        self.streams
            .terminal_eof(&entry.stream_name, reason, &entry.terminating);
    }

    fn mark_host_disconnected(&self, host_id: &str, max_connection_gen: u64) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for entry in state.terminals.values_mut() {
            if entry.host_id == host_id && entry.connection_gen <= max_connection_gen && entry.alive
            {
                entry.alive = false;
                self.streams.terminal_eof(
                    &entry.stream_name,
                    "helper_disconnected".to_string(),
                    &entry.terminating,
                );
            }
        }
    }

    fn has_terminal(&self, terminal_id: &str) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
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
        if !entry.alive {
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

    fn remove_for_close(
        &self,
        terminal_id: &str,
        reason: &str,
    ) -> Result<(String, u64), PtyError> {
        let entry = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .terminals
            .remove(terminal_id)
            .ok_or_else(|| PtyError::NotFound(terminal_id.to_string()))?;
        entry.terminating.store(true, Ordering::SeqCst);
        self.streams
            .close(&entry.stream_name, Some(reason.to_string()));
        Ok((entry.host_id, entry.connection_gen))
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
        ids.into_iter()
            .filter_map(|id| state.terminals.remove(&id))
            .map(|entry| FencedRemotePty {
                terminal_id: entry.terminal_id,
                host_id: entry.host_id,
                connection_gen: entry.connection_gen,
                stream_name: entry.stream_name,
                terminating: entry.terminating,
            })
            .collect()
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
}

impl Default for HelperManagerTimeouts {
    fn default() -> Self {
        Self {
            connect: DEFAULT_HELPER_CONNECT_TIMEOUT,
            rpc: DEFAULT_HELPER_RPC_TIMEOUT,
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
}

#[derive(Debug, Clone)]
struct RemoteWatchEntry {
    host_id: String,
    root: String,
    paths: Vec<String>,
    stream_name: String,
    remote_watch_id: Option<String>,
}

#[derive(Default)]
struct RemoteWatchRegistry {
    by_local_id: HashMap<String, RemoteWatchEntry>,
    by_remote_id: HashMap<(String, String), String>,
}

struct RemoteHistoryTask {
    config: Option<SshHostConfig>,
    prompt: String,
    entry_id: String,
}

/// Per-host registry managing lazy connections to `pt-ssh-helper --stdio`,
/// event forwarding, remote watch lifecycle/re-arming across reconnects, and remote PTYs.
pub(crate) struct HelperManager {
    ssh_runner: Arc<dyn SshRunner>,
    streams: StreamHub,
    timeouts: HelperManagerTimeouts,
    slots: StdMutex<HashMap<String, Arc<AsyncMutex<HostHelperSlot>>>>,
    live_clients: StdMutex<HashMap<String, HelperClient>>,
    event_tasks: StdMutex<HashMap<String, JoinHandle<()>>>,
    remote_watches: StdMutex<RemoteWatchRegistry>,
    remote_ptys: Arc<RemotePtyRegistry>,
    remote_history_queues: StdMutex<HashMap<(String, String), mpsc::Sender<RemoteHistoryTask>>>,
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
        let remote_ptys = Arc::new(RemotePtyRegistry::new(streams.clone()));
        Self {
            ssh_runner,
            streams,
            timeouts,
            slots: StdMutex::new(HashMap::new()),
            live_clients: StdMutex::new(HashMap::new()),
            event_tasks: StdMutex::new(HashMap::new()),
            remote_watches: StdMutex::new(RemoteWatchRegistry::default()),
            remote_ptys,
            remote_history_queues: StdMutex::new(HashMap::new()),
            shutting_down: AtomicBool::new(false),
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
                HelperClientError::Protocol(ProtocolError::UnexpectedEofBeforeReady { .. }) => {
                    let stderr_text = stderr.snapshot();
                    if stderr_text.contains(HELPER_MISSING_MARKER) {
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
                    config_path_override: None,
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
    /// `host_id` as ended, start its event pump before re-arming watches, and re-arm
    /// any active remote watches for `host_id` (emitting rescan for each).
    async fn activate_client(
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
        if let Some(cfg) = config {
            slot.last_config = Some(cfg);
        }
        slot.client = Some(client.clone());
        slot.env_info = env_info;

        self.live_clients
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(host_id.to_string(), client.clone());

        // Subscribe to helper events BEFORE re-arming watches or returning the client
        // so no watch or PTY events are missed.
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

        self.rearm_watches_for_host(host_id, &client).await;
        generation
    }

    /// Tear down any cached helper in `slot` (closing the client, aborting its event pump,
    /// clearing remote watch IDs, and marking remote PTYs disconnected).
    fn evict_slot_locked(&self, host_id: &str, slot: &mut HostHelperSlot, manual: bool) {
        let prev_gen = slot.generation;
        if manual {
            slot.manual_disconnect = true;
        }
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
        self.clear_remote_watch_ids(host_id);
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

        let Some(cfg) = config else {
            if slot.client.is_some() || slot.last_config.is_some() {
                self.evict_slot_locked(host_id, &mut slot, true);
            }
            return Err(HelperConnectError::UnconfiguredHost(host_id.to_string()));
        };

        if let Some(existing) = slot.client.as_ref() {
            if !existing.is_closed() && slot.last_config.as_ref() == Some(cfg) {
                return Ok((existing.clone(), slot.generation));
            }
            self.evict_slot_locked(host_id, &mut slot, false);
        }

        let (client, env_info) = self.connect_fresh(host_id, cfg).await?;
        let generation = self
            .activate_client(
                host_id,
                &mut slot,
                client.clone(),
                Some(env_info),
                Some(cfg.clone()),
                true,
            )
            .await;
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
    /// `Ok(false)` if no longer needed (e.g. no active watches), or `Err(err)` on connect failure.
    fn reconnect_if_stale<'a>(
        self: &'a Arc<Self>,
        host_id: &'a str,
        expected_generation: u64,
        cfg: &'a SshHostConfig,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<bool, HelperConnectError>> + Send + 'a>,
    > {
        Box::pin(async move {
            if self.shutting_down.load(Ordering::Acquire) || !self.has_active_watches(host_id) {
                return Ok(false);
            }
            let slot_lock = self.slot_for(host_id);
            let mut slot = slot_lock.lock().await;
            if slot.generation != expected_generation || slot.manual_disconnect {
                return Ok(true);
            }
            if let Some(existing) = slot.client.as_ref() {
                if !existing.is_closed() {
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
            self.activate_client(
                host_id,
                &mut slot,
                client,
                Some(env_info),
                Some(cfg.clone()),
                false,
            )
            .await;
            Ok(true)
        })
    }

    /// Proactively disconnect and evict any cached helper whose host alias was removed or
    /// whose [`SshHostConfig`] changed.
    pub(crate) async fn sync_configured_hosts(&self, configured: &[SshHostConfig]) {
        let snapshot: Vec<(String, Arc<AsyncMutex<HostHelperSlot>>)> = {
            let slots = self
                .slots
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            slots
                .iter()
                .map(|(host_id, lock)| (host_id.clone(), Arc::clone(lock)))
                .collect()
        };

        for (host_id, slot_lock) in snapshot {
            let matching_cfg = host_id
                .strip_prefix("ssh:")
                .and_then(|alias| configured.iter().find(|h| h.alias == alias));
            let mut slot = slot_lock.lock().await;
            let should_evict = match matching_cfg {
                None => slot.client.is_some() || slot.last_config.is_some(),
                Some(cfg) => slot.last_config.as_ref() != Some(cfg),
            };
            if should_evict {
                self.evict_slot_locked(&host_id, &mut slot, true);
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
        self.activate_client(host_id, &mut slot, client, env_info, config, true)
            .await;
    }

    /// Close and clear any cached helper connection for `host_id`, marking all prior
    /// remote PTYs for that host as ended and clearing remote watch IDs.
    #[allow(dead_code)]
    pub(crate) async fn disconnect(&self, host_id: &str) {
        let slot_lock = self.slot_for(host_id);
        let mut slot = slot_lock.lock().await;
        self.evict_slot_locked(host_id, &mut slot, true);
    }

    /// Synchronously tear down all helper connections, background event tasks, remote
    /// watch streams, and remote PTY streams (called from `Core::drop`).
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
        match self
            .remote_ptys
            .register_terminal(host_id, conn_gen, session_key, terminal, pid)
        {
            Ok(info) => Ok(info),
            Err(err) => {
                // Session was archived concurrently while PtySpawn was in flight: close on helper.
                let _ = tokio::time::timeout(
                    REMOTE_PTY_CLOSE_TIMEOUT,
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
        let (host_id, conn_gen) = self.remote_ptys.remove_for_close(terminal_id, "closed")?;
        if let Some(client) = self.active_client_for_gen(&host_id, conn_gen).await {
            let res = tokio::time::timeout(
                REMOTE_PTY_CLOSE_TIMEOUT,
                client.request(ControlRequest::PtyClose {
                    terminal_id: terminal_id.to_string(),
                }),
            )
            .await;
            if let Ok(Err(err)) = res {
                match err {
                    HelperClientError::Disconnected
                    | HelperClientError::Remote(HelperWireError::PtyNotFound { .. })
                    | HelperClientError::Remote(HelperWireError::PtyClosed { .. }) => {}
                    other => return Err(helper_client_error_to_pty(other, Some(terminal_id))),
                }
            }
        }
        Ok(())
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
        let task = RemoteHistoryTask {
            config,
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
                            .prompt_history_append(
                                &task_host_id,
                                item.config.as_ref(),
                                &task_project,
                                &item.prompt,
                                Some(item.entry_id),
                            )
                            .await
                        {
                            Ok(resp) => {
                                if let Some(notice) = resp.notice {
                                    eprintln!(
                                        "warning: could not record accepted prompt in remote history for {task_host_id}:{task_project}: {notice}"
                                    );
                                }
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
    pub(crate) async fn watch_start(
        self: &Arc<Self>,
        host_id: &str,
        config: Option<&SshHostConfig>,
        root: &str,
        paths: &[String],
    ) -> Result<FsWatchResponse, WatcherError> {
        let client = self
            .get_or_connect(host_id, config)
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

        let watch_id = format!("watch-{}", Uuid::new_v4().simple());
        let stream_name = format!("fs_watch:{watch_id}");
        {
            let mut reg = self
                .remote_watches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            reg.by_remote_id.insert(
                (host_id.to_string(), remote_resp.watch_id.clone()),
                watch_id.clone(),
            );
            reg.by_local_id.insert(
                watch_id.clone(),
                RemoteWatchEntry {
                    host_id: host_id.to_string(),
                    root: root.to_string(),
                    paths: paths.to_vec(),
                    stream_name: stream_name.clone(),
                    remote_watch_id: Some(remote_resp.watch_id),
                },
            );
        }

        Ok(FsWatchResponse {
            watch_id,
            stream_name,
        })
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
    pub(crate) async fn watch_update(
        self: &Arc<Self>,
        watch_id: &str,
        config: Option<&SshHostConfig>,
        paths: &[String],
    ) -> Result<(), WatcherError> {
        let (host_id, root, stream_name) = {
            let mut reg = self
                .remote_watches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(entry) = reg.by_local_id.get_mut(watch_id) else {
                return Err(WatcherError::WatchNotFound(watch_id.to_string()));
            };
            entry.paths = paths.to_vec();
            (
                entry.host_id.clone(),
                entry.root.clone(),
                entry.stream_name.clone(),
            )
        };

        let client = self
            .get_or_connect(&host_id, config)
            .await
            .map_err(|err| err.into_watcher_error())?;

        let current_remote_id = {
            let reg = self
                .remote_watches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match reg.by_local_id.get(watch_id) {
                Some(entry) => entry.remote_watch_id.clone(),
                None => return Err(WatcherError::WatchNotFound(watch_id.to_string())),
            }
        };

        if let Some(rid) = current_remote_id {
            match client
                .request(ControlRequest::FsWatchUpdate {
                    watch_id: rid,
                    paths: paths.to_vec(),
                })
                .await
            {
                Ok(ControlResponse::Ok) => return Ok(()),
                Ok(_) => {
                    return Err(WatcherError::Notify(
                        "unexpected response to FsWatchUpdate".to_string(),
                    ));
                }
                Err(HelperClientError::Remote(HelperWireError::WatchNotFound { .. })) => {
                    // Fall through and re-start the watch on the helper.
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

        let still_present = {
            let mut reg_guard = self
                .remote_watches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let reg = &mut *reg_guard;
            if let Some(entry) = reg.by_local_id.get_mut(watch_id) {
                if let Some(old_rid) = entry.remote_watch_id.replace(remote_resp.watch_id.clone()) {
                    reg.by_remote_id.remove(&(host_id.clone(), old_rid));
                }
                reg.by_remote_id
                    .insert((host_id, remote_resp.watch_id.clone()), watch_id.to_string());
                true
            } else {
                false
            }
        };

        if still_present {
            self.push_rescan(&stream_name);
            Ok(())
        } else {
            let _ = client
                .request(ControlRequest::FsWatchStop {
                    watch_id: remote_resp.watch_id,
                })
                .await;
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

        let final_path = out_dir.join(format!("{session_id}.{}", format.file_extension()));
        let tmp_path = out_dir.join(format!(
            ".{session_id}.{}.tmp-{}",
            format.file_extension(),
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

        std::fs::rename(&tmp_path, &final_path).map_err(|err| {
            RemoteExportError::Failed(format!(
                "finalize export file {}: {err}",
                final_path.display()
            ))
        })?;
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

    fn clear_remote_watch_ids(&self, host_id: &str) {
        let mut reg = self
            .remote_watches
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        reg.by_remote_id.retain(|(h, _), _| h != host_id);
        for entry in reg.by_local_id.values_mut() {
            if entry.host_id == host_id {
                entry.remote_watch_id = None;
            }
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

    async fn rearm_watches_for_host(&self, host_id: &str, client: &HelperClient) {
        let entries: Vec<(String, String, Vec<String>, String)> = {
            let mut reg = self
                .remote_watches
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            reg.by_remote_id.retain(|(h, _), _| h != host_id);
            reg.by_local_id
                .iter_mut()
                .filter(|(_, e)| e.host_id == host_id)
                .map(|(local_id, e)| {
                    e.remote_watch_id = None;
                    (
                        local_id.clone(),
                        e.root.clone(),
                        e.paths.clone(),
                        e.stream_name.clone(),
                    )
                })
                .collect()
        };

        for (local_id, root, paths, stream_name) in entries {
            if client.is_closed() || self.shutting_down.load(Ordering::Acquire) {
                break;
            }
            let resp = match client
                .request(ControlRequest::FsWatchStart {
                    root,
                    paths: paths.clone(),
                })
                .await
            {
                Ok(ControlResponse::FsWatch(resp)) => resp,
                _ => continue,
            };

            enum PostRearm {
                Done,
                StopOrphan,
                SyncPaths(Vec<String>),
            }

            let action = {
                let mut reg_guard = self
                    .remote_watches
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let reg = &mut *reg_guard;
                if let Some(entry) = reg.by_local_id.get_mut(&local_id) {
                    if let Some(prev_rid) = entry.remote_watch_id.replace(resp.watch_id.clone()) {
                        reg.by_remote_id.remove(&(host_id.to_string(), prev_rid));
                    }
                    reg.by_remote_id.insert(
                        (host_id.to_string(), resp.watch_id.clone()),
                        local_id.clone(),
                    );
                    if entry.paths != paths {
                        PostRearm::SyncPaths(entry.paths.clone())
                    } else {
                        PostRearm::Done
                    }
                } else {
                    PostRearm::StopOrphan
                }
            };

            match action {
                PostRearm::StopOrphan => {
                    let _ = client
                        .request(ControlRequest::FsWatchStop {
                            watch_id: resp.watch_id,
                        })
                        .await;
                }
                PostRearm::SyncPaths(updated_paths) => {
                    let _ = client
                        .request(ControlRequest::FsWatchUpdate {
                            watch_id: resp.watch_id,
                            paths: updated_paths,
                        })
                        .await;
                    self.push_rescan(&stream_name);
                }
                PostRearm::Done => {
                    self.push_rescan(&stream_name);
                }
            }
        }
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
                        data_base64,
                        ..
                    } => {
                        if let Ok(bytes) = BASE64.decode(&data_base64) {
                            manager.remote_ptys.on_pty_output(
                                &host_id,
                                generation,
                                &terminal_id,
                                &bytes,
                            );
                        }
                    }
                    HelperEvent::PtyExit {
                        terminal_id,
                        exit_code,
                    } => {
                        manager.remote_ptys.on_pty_exit(
                            &host_id,
                            generation,
                            &terminal_id,
                            exit_code,
                        );
                    }
                    _ => {}
                }
            }
            Err(broadcast::error::RecvError::Lagged(_)) => {
                // Never drop watcher events silently on broadcast lag: emit rescan for
                // every active remote watch on this host.
                let Some(manager) = weak.upgrade() else {
                    return;
                };
                manager.push_rescan_all_for_host(&host_id);
            }
            Err(broadcast::error::RecvError::Closed) => break,
        }
    }

    // Helper client disconnected: mark prior remote PTYs ended, clear remote watch IDs,
    // and reconnect with backoff if this host still has active watches and was not manually
    // disconnected.
    let Some(manager) = weak.upgrade() else {
        return;
    };
    manager.remote_ptys.mark_host_disconnected(&host_id, generation);
    if manager.shutting_down.load(Ordering::Acquire) {
        return;
    }

    let (should_reconnect, config) = {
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
        manager.clear_remote_watch_ids(&host_id);
        (manager.has_active_watches(&host_id), slot.last_config.clone())
    };

    if !should_reconnect {
        return;
    }
    let Some(cfg) = config else {
        return;
    };

    let mut backoff = RECONNECT_INITIAL_BACKOFF;
    loop {
        tokio::time::sleep(backoff).await;
        let Some(manager) = weak.upgrade() else {
            return;
        };
        if manager.shutting_down.load(Ordering::Acquire) || !manager.has_active_watches(&host_id) {
            return;
        }
        match manager.reconnect_if_stale(&host_id, generation, &cfg).await {
            Ok(_) => return,
            Err(err) if err.is_permanent() => return,
            Err(_) => {
                backoff = (backoff * 2).min(RECONNECT_MAX_BACKOFF);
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
        mgr.sync_configured_hosts(&[cfg_v2.clone()]).await;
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
}

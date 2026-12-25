//! Per-host SSH helper lifecycle manager (`HelperManager`).
//!
//! Lazily spawns and caches one [`HelperClient`] per SSH `host_id` (e.g. `"ssh:devbox"`),
//! shared across all sessions on that host. Manages remote file watches (routing events
//! into `StreamHub`, emitting rescan signals on overflow, and automatically re-arming
//! watches + emitting rescan on helper reconnect).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::Duration;

use pt_bridge::{FsWatchEvent, FsWatchEventKind, FsWatchResponse, SshHostConfig};
use pt_fleet::{FleetError, HostFsError, SshRunner};
use pt_host::{
    ControlRequest, ControlResponse, HelperClient, HelperClientError, HelperEvent, HelperWireError,
    ProtocolError, StreamHub, WatcherError, HELPER_PROTOCOL_VERSION,
};
use thiserror::Error;
use tokio::sync::{broadcast, watch, Mutex as AsyncMutex};
use tokio::task::JoinHandle;
use uuid::Uuid;

const HELPER_MISSING_MARKER: &str = "PT-SSH-HELPER-MISSING";
const RECONNECT_INITIAL_BACKOFF: Duration = Duration::from_millis(100);
const RECONNECT_MAX_BACKOFF: Duration = Duration::from_secs(5);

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

/// Per-host registry managing lazy connections to `pt-ssh-helper --stdio`,
/// event forwarding, and remote watch lifecycle/re-arming across reconnects.
pub(crate) struct HelperManager {
    ssh_runner: Arc<dyn SshRunner>,
    streams: StreamHub,
    slots: StdMutex<HashMap<String, Arc<AsyncMutex<HostHelperSlot>>>>,
    live_clients: StdMutex<HashMap<String, HelperClient>>,
    event_tasks: StdMutex<HashMap<String, JoinHandle<()>>>,
    remote_watches: StdMutex<RemoteWatchRegistry>,
    shutting_down: AtomicBool,
}

impl HelperManager {
    pub(crate) fn new(ssh_runner: Arc<dyn SshRunner>, streams: StreamHub) -> Self {
        Self {
            ssh_runner,
            streams,
            slots: StdMutex::new(HashMap::new()),
            live_clients: StdMutex::new(HashMap::new()),
            event_tasks: StdMutex::new(HashMap::new()),
            remote_watches: StdMutex::new(RemoteWatchRegistry::default()),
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

    async fn connect_fresh(
        &self,
        host_id: &str,
        cfg: &SshHostConfig,
    ) -> Result<(HelperClient, RemoteHelperEnvInfo), HelperConnectError> {
        let script = helper_launch_script();
        let stream = self
            .ssh_runner
            .spawn_exec_stream(&cfg.alias, &script)
            .await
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
        let client = HelperClient::connect(reader, writer)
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
                other => HelperConnectError::Transport {
                    host_id: host_id.to_string(),
                    message: other.to_string(),
                },
            })?;

        let hello_resp = client
            .hello(None)
            .await
            .map_err(|err| HelperConnectError::Transport {
                host_id: host_id.to_string(),
                message: format!("hello handshake failed: {err}"),
            })?;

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
                return Err(HelperConnectError::Transport {
                    host_id: host_id.to_string(),
                    message: "unexpected response to Hello handshake".to_string(),
                });
            }
        };

        Ok((client, env_info))
    }

    /// Install a newly connected client into `slot`, start its event pump before re-arming
    /// watches, and re-arm any active remote watches for `host_id` (emitting rescan for each).
    async fn activate_client(
        self: &Arc<Self>,
        host_id: &str,
        slot: &mut HostHelperSlot,
        client: HelperClient,
        env_info: Option<RemoteHelperEnvInfo>,
        config: Option<SshHostConfig>,
        abort_previous_task: bool,
    ) {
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

        // Subscribe to helper events BEFORE re-arming watches so no watch events are missed.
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
    }

    /// Return the active [`HelperClient`] for `host_id`, lazily spawning `pt-ssh-helper`
    /// over `SshRunner::spawn_exec_stream` if needed.
    pub(crate) async fn get_or_connect(
        self: &Arc<Self>,
        host_id: &str,
        config: Option<&SshHostConfig>,
    ) -> Result<HelperClient, HelperConnectError> {
        let slot_lock = self.slot_for(host_id);
        let mut slot = slot_lock.lock().await;

        if let Some(existing) = slot.client.as_ref().filter(|c| !c.is_closed()).cloned() {
            if let Some(cfg) = config {
                slot.last_config = Some(cfg.clone());
            }
            return Ok(existing);
        }
        if slot.client.is_some() {
            slot.client = None;
            slot.env_info = None;
            self.live_clients
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(host_id);
        }

        let Some(cfg) = config else {
            return Err(HelperConnectError::UnconfiguredHost(host_id.to_string()));
        };

        let (client, env_info) = self.connect_fresh(host_id, cfg).await?;
        self.activate_client(
            host_id,
            &mut slot,
            client.clone(),
            Some(env_info),
            Some(cfg.clone()),
            true,
        )
        .await;
        Ok(client)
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
    /// install/update in H4 or in tests). Re-arms any active remote watches for `host_id`.
    #[allow(dead_code)]
    pub(crate) async fn register_client(
        self: &Arc<Self>,
        host_id: &str,
        client: HelperClient,
        env_info: Option<RemoteHelperEnvInfo>,
    ) {
        let slot_lock = self.slot_for(host_id);
        let mut slot = slot_lock.lock().await;
        self.activate_client(host_id, &mut slot, client, env_info, None, true)
            .await;
    }

    /// Close and clear any cached helper connection for `host_id`.
    #[allow(dead_code)]
    pub(crate) async fn disconnect(&self, host_id: &str) {
        let slot_lock = self.slot_for(host_id);
        let mut slot = slot_lock.lock().await;
        slot.manual_disconnect = true;
        slot.generation = slot.generation.wrapping_add(1);
        if let Some(client) = slot.client.take() {
            client.close();
        }
        slot.env_info = None;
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
    }

    /// Synchronously tear down all helper connections, background event tasks, and
    /// remote watch streams (called from `Core::drop`).
    pub(crate) fn shutdown_all(&self) {
        self.shutting_down.store(true, Ordering::Release);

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

    // ------------------------------------------------------------------------
    // Remote File Watching (H6)
    // ------------------------------------------------------------------------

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
            reg.by_remote_id
                .insert((host_id.to_string(), remote_resp.watch_id.clone()), watch_id.clone());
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
                    reg.by_remote_id
                        .insert((host_id.to_string(), resp.watch_id.clone()), local_id.clone());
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

    // Helper client disconnected: clear remote watch IDs and reconnect with backoff if
    // this host still has active watches and was not manually disconnected.
    let Some(manager) = weak.upgrade() else {
        return;
    };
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

//! Slim pure-Rust remote helper (`pt-ssh-helper`) served over SSH stdio.
//!
//! No daemon mode, no listening socket: emits the opening ready marker on stdout,
//! multiplexes length-prefixed binary frames over stdin/stdout, and on stdin EOF
//! kills all spawned PTYs, drops watches, and exits cleanly with status 0.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use pt_bridge::{ConfigWatcherStatus, FsWatchEvent, RpcError, StreamFrame};
use pt_fleet::{
    expand_tilde_local, home_dir, resolve_polytoken_config_root, HostFs, LocalHostFs,
    ResolvedPolytokenConfig, REMOTE_PATH_EXPORT_PREFIX,
};
use pt_host::prompt_history::PROMPT_HISTORY_DIR_NAME;
use pt_host::{
    compute_config_fingerprint, read_frame, resolve_artifact_policy, resolve_subasset,
    write_ready_marker, ArtifactPolicyError, ArtifactResolutionRequest, ConfigWatcherHandle,
    ControlRequest, ControlResponse, Frame, FrameKind, FrameWriter, FsWatcherManager, HelperEvent,
    HelperWireError, LocalAttachmentWriter, OutboundStreamSender, PromptHistoryStore,
    ProtocolError, PtyManager, ResolveTranscriptOptions, StreamHub, StreamSubscription,
    SubassetError, WriteQueueError, BULK_CHUNK_BYTES, DEFAULT_CONFIG_WATCH_DEBOUNCE,
    DEFAULT_STREAM_WINDOW_BYTES, HELPER_PROTOCOL_VERSION, MAX_ARTIFACT_BYTES, MAX_FRAME_BYTES,
    MAX_IN_FLIGHT_REQUESTS, STREAM_WINDOW_LOW_WATER,
};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, BufReader};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use uuid::Uuid;

const INBOUND_UPLOAD_QUEUE_CAPACITY: usize = 32;

/// Frame-safe ceiling for `FsReadText` `max_bytes` so a caller cannot force reading
/// more raw bytes than can possibly fit in a single `MAX_FRAME_BYTES` JSON reply.
const MAX_FRAME_SAFE_TEXT_BYTES: usize = MAX_FRAME_BYTES - 64 * 1024;

/// Frame-safe ceiling for `FsReadImage` `max_bytes` (base64 expands 4/3x).
const MAX_FRAME_SAFE_IMAGE_BYTES: usize = (MAX_FRAME_BYTES - 64 * 1024) * 3 / 4;

/// Frame-safe JSON byte budget for `PromptHistoryRead` responses so oversized history
/// files return the newest page well below `MAX_FRAME_BYTES` instead of failing with `FrameTooLarge`.
const MAX_FRAME_SAFE_PROMPT_HISTORY_BYTES: usize = MAX_FRAME_BYTES - 64 * 1024;

enum InboundStreamEvent {
    Data(Vec<u8>),
    End,
    Error(HelperWireError),
    Cancelled,
}

struct InFlightTask {
    handle: JoinHandle<()>,
    associated_stream_id: Option<u64>,
    cancel_flag: Arc<AtomicBool>,
}

/// Ownership guard for a newly spawned PTY until delivery to the client is committed
/// under the `in_flight` lock. If the `PtySpawn` request is cancelled or aborted at any
/// point — including while `spawn_blocking` is still running — dropping this guard
/// closes the PTY immediately so no unclosable terminal leaks.
struct PtyCleanupGuard {
    pty_manager: Arc<PtyManager>,
    terminal_id: Option<String>,
}

impl PtyCleanupGuard {
    fn new(pty_manager: Arc<PtyManager>, terminal_id: String) -> Self {
        Self {
            pty_manager,
            terminal_id: Some(terminal_id),
        }
    }

    fn disarm(&mut self) {
        self.terminal_id = None;
    }

    fn close_now(mut self) {
        if let Some(terminal_id) = self.terminal_id.take() {
            let _ = self.pty_manager.close(&terminal_id);
        }
    }
}

impl Drop for PtyCleanupGuard {
    fn drop(&mut self) {
        if let Some(terminal_id) = self.terminal_id.take() {
            let pty_manager = Arc::clone(&self.pty_manager);
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn_blocking(move || {
                    let _ = pty_manager.close(&terminal_id);
                });
            } else {
                let _ = pty_manager.close(&terminal_id);
            }
        }
    }
}

/// Ownership guard for a newly started FS watch until delivery to the client is committed
/// under the `in_flight` lock. Prevents leaking OS watches if `FsWatchStart` is cancelled.
struct WatchCleanupGuard {
    fs_watchers: Arc<FsWatcherManager>,
    watch_id: Option<String>,
}

impl WatchCleanupGuard {
    fn new(fs_watchers: Arc<FsWatcherManager>, watch_id: String) -> Self {
        Self {
            fs_watchers,
            watch_id: Some(watch_id),
        }
    }

    fn disarm(&mut self) {
        self.watch_id = None;
    }

    fn stop_now(mut self) {
        if let Some(watch_id) = self.watch_id.take() {
            let _ = self.fs_watchers.stop(&watch_id);
        }
    }
}

impl Drop for WatchCleanupGuard {
    fn drop(&mut self) {
        if let Some(watch_id) = self.watch_id.take() {
            let fs_watchers = Arc::clone(&self.fs_watchers);
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn_blocking(move || {
                    let _ = fs_watchers.stop(&watch_id);
                });
            } else {
                let _ = fs_watchers.stop(&watch_id);
            }
        }
    }
}

struct PendingWatchForwarder {
    watch_id: String,
    sub: StreamSubscription,
}

struct PendingConfigWatcher {
    handle: ConfigWatcherHandle,
    events_rx: mpsc::UnboundedReceiver<HelperEvent>,
}

struct ActiveConfigWatcher {
    handle: ConfigWatcherHandle,
    forwarder: JoinHandle<()>,
}

impl ActiveConfigWatcher {
    fn stop(self) {
        self.forwarder.abort();
        drop(self.handle);
    }
}

struct RequestOutcome {
    response: ControlResponse,
    pty_cleanup: Option<PtyCleanupGuard>,
    watch_cleanup: Option<WatchCleanupGuard>,
    watch_forwarder: Option<PendingWatchForwarder>,
    pty_stream: Option<(String, StreamSubscription)>,
    config_watcher: Option<PendingConfigWatcher>,
}

impl RequestOutcome {
    fn ok(response: ControlResponse) -> Self {
        Self {
            response,
            pty_cleanup: None,
            watch_cleanup: None,
            watch_forwarder: None,
            pty_stream: None,
            config_watcher: None,
        }
    }

    fn disarm_cleanup(&mut self) {
        if let Some(guard) = self.pty_cleanup.as_mut() {
            guard.disarm();
        }
        if let Some(guard) = self.watch_cleanup.as_mut() {
            guard.disarm();
        }
    }
}

struct ServerState {
    writer: FrameWriter,
    in_flight: Mutex<HashMap<u64, InFlightTask>>,
    /// Maps a `BulkDownloadStart` request ID to its detached outbound stream ID until
    /// the producer finishes, so a `CancelRequest` arriving while `StreamStarted` is in
    /// flight still cancels the detached download stream cleanly.
    active_download_requests: Mutex<HashMap<u64, u64>>,
    inbound_streams: Mutex<HashMap<u64, mpsc::Sender<InboundStreamEvent>>>,
    streams: StreamHub,
    pty_forwarders: Mutex<HashMap<String, JoinHandle<()>>>,
    pty_manager: Arc<PtyManager>,
    fs_watchers: Arc<FsWatcherManager>,
    watch_forwarders: Mutex<HashMap<String, JoinHandle<()>>>,
    config_watcher: Mutex<Option<ActiveConfigWatcher>>,
    default_config_path_override: Mutex<Option<PathBuf>>,
    prompt_history_read_budget: usize,
}

struct DownloadRequestCleanup {
    state: Arc<ServerState>,
    req_id: u64,
}

impl Drop for DownloadRequestCleanup {
    fn drop(&mut self) {
        self.state
            .active_download_requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&self.req_id);
    }
}

impl ServerState {
    fn new(writer: FrameWriter) -> Self {
        let streams = StreamHub::default();
        let pty_manager = Arc::new(PtyManager::new(streams.clone()));
        let fs_watchers = Arc::new(FsWatcherManager::new(streams.clone()));
        Self {
            writer,
            in_flight: Mutex::new(HashMap::new()),
            active_download_requests: Mutex::new(HashMap::new()),
            inbound_streams: Mutex::new(HashMap::new()),
            streams,
            pty_forwarders: Mutex::new(HashMap::new()),
            pty_manager,
            fs_watchers,
            watch_forwarders: Mutex::new(HashMap::new()),
            config_watcher: Mutex::new(None),
            default_config_path_override: Mutex::new(None),
            prompt_history_read_budget: MAX_FRAME_SAFE_PROMPT_HISTORY_BYTES,
        }
    }

    fn spawn_pty_forwarder(self: &Arc<Self>, terminal_id: String, mut sub: StreamSubscription) {
        let state = Arc::clone(self);
        let writer = self.writer.clone();
        let tid = terminal_id.clone();
        let handle = tokio::spawn(async move {
            while let Some(frame) = sub.recv().await {
                match frame {
                    StreamFrame::Bytes { seq, data_base64 } => {
                        let event = HelperEvent::PtyOutput {
                            terminal_id: tid.clone(),
                            seq,
                            data_base64,
                        };
                        if let Ok(wire_frame) = Frame::json(FrameKind::Event, 0, &event) {
                            if writer.send_high(wire_frame).await.is_err() {
                                break;
                            }
                        }
                    }
                    StreamFrame::Closed { reason, .. } => {
                        let event = HelperEvent::PtyExit {
                            terminal_id: tid.clone(),
                            exit_code: parse_exit_code_from_reason(reason.as_deref()),
                        };
                        if let Ok(wire_frame) = Frame::json(FrameKind::Event, 0, &event) {
                            let _ = writer.send_high(wire_frame).await;
                        }
                        break;
                    }
                    StreamFrame::Overflow { seq, dropped } => {
                        let event = HelperEvent::PtyOverflow {
                            terminal_id: tid.clone(),
                            seq,
                            dropped,
                        };
                        if let Ok(wire_frame) = Frame::json(FrameKind::Event, 0, &event) {
                            if writer.send_high(wire_frame).await.is_err() {
                                break;
                            }
                        }
                    }
                    StreamFrame::Json { .. } => {}
                }
            }
            state
                .pty_forwarders
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&tid);
        });
        let prev = self
            .pty_forwarders
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(terminal_id, handle);
        if let Some(prev) = prev {
            prev.abort();
        }
    }

    fn set_default_config_path_override(&self, path: Option<PathBuf>) {
        *self
            .default_config_path_override
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = path;
    }

    fn resolve_config_root(
        &self,
        config_path_override: Option<&str>,
    ) -> Option<ResolvedPolytokenConfig> {
        let effective_override = config_path_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(expand_tilde_remote)
            .or_else(|| {
                self.default_config_path_override
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .clone()
            });
        resolve_polytoken_config_root(effective_override.as_deref(), None)
    }

    fn prompt_history_store(&self, config_path_override: Option<&str>) -> PromptHistoryStore {
        let base_dir = self
            .resolve_config_root(config_path_override)
            .map(|cfg| cfg.config_dir.join(PROMPT_HISTORY_DIR_NAME));
        PromptHistoryStore::new(base_dir)
    }

    fn install_config_watcher(&self, pending: PendingConfigWatcher) {
        let writer = self.writer.clone();
        let mut events_rx = pending.events_rx;
        let forwarder = tokio::spawn(async move {
            while let Some(event) = events_rx.recv().await {
                if let Ok(wire_frame) = Frame::json(FrameKind::Event, 0, &event) {
                    if writer.send_high(wire_frame).await.is_err() {
                        break;
                    }
                }
            }
        });
        let prev = self
            .config_watcher
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .replace(ActiveConfigWatcher {
                handle: pending.handle,
                forwarder,
            });
        if let Some(prev) = prev {
            tokio::task::spawn_blocking(move || prev.stop());
        }
    }

    fn stop_config_watcher_async(&self) {
        let prev = self
            .config_watcher
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(prev) = prev {
            tokio::task::spawn_blocking(move || prev.stop());
        }
    }
    fn register_inbound_stream(&self, stream_id: u64) -> mpsc::Receiver<InboundStreamEvent> {
        let (tx, rx) = mpsc::channel(INBOUND_UPLOAD_QUEUE_CAPACITY);
        self.inbound_streams
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(stream_id, tx);
        rx
    }

    fn unregister_inbound_stream(&self, stream_id: u64) {
        self.inbound_streams
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&stream_id);
    }

    fn cancel_stream(&self, stream_id: u64) {
        self.writer.cancel_outbound_stream(stream_id);
        let removed_stream = self
            .inbound_streams
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&stream_id);
        if let Some(tx) = removed_stream {
            let _ = tx.try_send(InboundStreamEvent::Cancelled);
        }
    }

    fn spawn_watch_forwarder(self: &Arc<Self>, pending: PendingWatchForwarder) {
        let state = Arc::clone(self);
        let watch_id = pending.watch_id.clone();
        let task_watch_id = watch_id.clone();
        let handle = tokio::spawn(async move {
            forward_watch_events(Arc::clone(&state), task_watch_id.clone(), pending.sub).await;
            state
                .watch_forwarders
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&task_watch_id);
        });
        let prev = self
            .watch_forwarders
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(watch_id, handle);
        if let Some(old) = prev {
            old.abort();
        }
    }

    fn stop_watch_forwarder(&self, watch_id: &str) {
        if let Some(handle) = self
            .watch_forwarders
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(watch_id)
        {
            handle.abort();
        }
    }
    fn shutdown(&self) {
        let tasks = {
            let mut guard = self
                .in_flight
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::take(&mut *guard)
        };
        for (_, task) in tasks {
            task.cancel_flag.store(true, Ordering::Release);
            task.handle.abort();
        }
        self.active_download_requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
        let streams = {
            let mut guard = self
                .inbound_streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::take(&mut *guard)
        };
        for (_, tx) in streams {
            let _ = tx.try_send(InboundStreamEvent::Cancelled);
        }
        let watch_forwarders = {
            let mut guard = self
                .watch_forwarders
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::take(&mut *guard)
        };
        for (_, handle) in watch_forwarders {
            handle.abort();
        }
        // Drop all active OS watches and join their debounce threads before exiting.
        let _ = self.fs_watchers.stop_all();
        if let Some(cfg_watcher) = self
            .config_watcher
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
        {
            cfg_watcher.stop();
        }
        let pty_forwarders = {
            let mut guard = self
                .pty_forwarders
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::take(&mut *guard)
        };
        for (_, handle) in pty_forwarders {
            handle.abort();
        }
        // Kill and reap all spawned PTYs before exiting.
        let _ = self.pty_manager.close_all();
        self.writer.mark_closed();
    }
}

fn parse_exit_code_from_reason(reason: Option<&str>) -> Option<i32> {
    match reason {
        Some("eof") => Some(0),
        Some(other) => other
            .strip_prefix("exit:")
            .and_then(|code| code.trim().parse::<i32>().ok()),
        None => None,
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [flag] if flag == "--protocol-version" => {
            println!("{HELPER_PROTOCOL_VERSION}");
            return;
        }
        [flag] if flag == "--stdio" => {}
        _ => {
            eprintln!("usage: pt-ssh-helper [--stdio | --protocol-version]");
            std::process::exit(2);
        }
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("build tokio runtime");

    let exit_code = rt.block_on(run_stdio_server());
    std::process::exit(exit_code);
}

async fn run_stdio_server() -> i32 {
    let mut stdout = tokio::io::stdout();
    if let Err(err) = write_ready_marker(&mut stdout, HELPER_PROTOCOL_VERSION).await {
        eprintln!("pt-ssh-helper: failed to write ready marker: {err}");
        return 1;
    }

    let (writer, writer_handle) = FrameWriter::spawn(stdout, MAX_FRAME_BYTES);
    let state = Arc::new(ServerState::new(writer.clone()));
    let mut stdin = BufReader::new(tokio::io::stdin());

    loop {
        match read_frame(&mut stdin, MAX_FRAME_BYTES).await {
            Ok(Some(frame)) => {
                handle_inbound_frame(&state, frame).await;
            }
            Ok(None) => {
                // Clean stdin EOF: tear down all PTYs/watches and exit 0.
                break;
            }
            Err(ProtocolError::FrameTooLarge { length, max_bytes }) => {
                let err = HelperWireError::ProtocolError {
                    message: format!(
                        "frame payload length {length} exceeds maximum allowed {max_bytes} bytes"
                    ),
                };
                if let Ok(err_frame) = Frame::json(FrameKind::ControlError, 0, &err) {
                    let _ = state.writer.send_high(err_frame).await;
                }
                // Give the writer a brief moment to flush the error frame before closing.
                tokio::time::sleep(Duration::from_millis(25)).await;
                break;
            }
            Err(_) => {
                break;
            }
        }
    }

    state.shutdown();
    drop(state);
    drop(writer);
    let _ = tokio::time::timeout(Duration::from_secs(2), writer_handle).await;
    0
}

async fn handle_inbound_frame(state: &Arc<ServerState>, frame: Frame) {
    match frame.kind {
        FrameKind::ControlRequest => {
            let req_id = frame.id;
            let req: ControlRequest = match serde_json::from_slice(&frame.payload) {
                Ok(req) => req,
                Err(err) => {
                    send_control_error(
                        &state.writer,
                        req_id,
                        HelperWireError::ProtocolError {
                            message: format!("invalid control request JSON: {err}"),
                        },
                    )
                    .await;
                    return;
                }
            };

            let associated_stream_id = req.associated_stream_id();

            // Hold the in_flight lock across stream pre-registration + spawn + insert so:
            // 1. fast handlers cannot complete before `req_id` is inserted,
            // 2. inbound upload streams are registered before following StreamData frames arrive,
            // 3. outbound download streams are registered before any early CancelStream arrives.
            let enqueue_result: Result<(), HelperWireError> = {
                let mut guard = state
                    .in_flight
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if guard.len() >= MAX_IN_FLIGHT_REQUESTS {
                    Err(HelperWireError::TooManyInFlight {
                        max_in_flight: MAX_IN_FLIGHT_REQUESTS,
                        message: "helper in-flight request limit reached".to_string(),
                    })
                } else {
                    let pre_registered_rx = match &req {
                        ControlRequest::BulkUploadStart { stream_id, .. }
                        | ControlRequest::UploadAttachmentStart { stream_id, .. } => {
                            Some((*stream_id, state.register_inbound_stream(*stream_id)))
                        }
                        _ => None,
                    };
                    let pre_opened_outbound = match &req {
                        ControlRequest::BulkDownloadStart {
                            stream_id,
                            chunk_bytes,
                            ..
                        } => {
                            let chunk_size = chunk_bytes
                                .map(|c| c as usize)
                                .unwrap_or(BULK_CHUNK_BYTES)
                                .clamp(1, BULK_CHUNK_BYTES);
                            state
                                .writer
                                .open_outbound_stream(
                                    *stream_id,
                                    DEFAULT_STREAM_WINDOW_BYTES,
                                    chunk_size,
                                )
                                .map(|sender| Some((*stream_id, sender)))
                                .map_err(|err| HelperWireError::Internal {
                                    message: err.to_string(),
                                })
                        }
                        ControlRequest::ArtifactReadSubasset { stream_id, .. }
                        | ControlRequest::ExportSessionStart { stream_id, .. } => state
                            .writer
                            .open_outbound_stream(
                                *stream_id,
                                DEFAULT_STREAM_WINDOW_BYTES,
                                BULK_CHUNK_BYTES,
                            )
                            .map(|sender| Some((*stream_id, sender)))
                            .map_err(|err| HelperWireError::Internal {
                                message: err.to_string(),
                            }),
                        _ => Ok(None),
                    };

                    match pre_opened_outbound {
                        Ok(pre_opened_outbound) => {
                            let cancel_flag = Arc::new(AtomicBool::new(false));
                            let task_cancel_flag = Arc::clone(&cancel_flag);
                            let state_clone = Arc::clone(state);
                            let handle = tokio::spawn(async move {
                                let mut result = dispatch_request(
                                    &state_clone,
                                    req_id,
                                    req,
                                    pre_registered_rx,
                                    pre_opened_outbound,
                                    task_cancel_flag,
                                )
                                .await;
                                // Atomically commit delivery vs. cancellation under the in_flight lock.
                                // Only disarm resource cleanup guards (e.g. newly spawned PTYs) if this
                                // request is still active and will actually be delivered to the client.
                                let still_active = {
                                    let mut in_flight = state_clone
                                        .in_flight
                                        .lock()
                                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                                    let active = in_flight.remove(&req_id).is_some();
                                    if active {
                                        if let Ok(ref mut outcome) = result {
                                            outcome.disarm_cleanup();
                                        }
                                    }
                                    active
                                };
                                if still_active {
                                    match result {
                                        Ok(mut outcome) => {
                                            let watch_forwarder = outcome.watch_forwarder.take();
                                            let config_watcher = outcome.config_watcher.take();
                                            send_control_response(
                                                &state_clone.writer,
                                                req_id,
                                                &outcome.response,
                                            )
                                            .await;
                                            // Spawn watch, config-watch, and PTY event forwarding strictly after
                                            // the control response is queued on the FIFO high-priority writer so
                                            // events always follow the start/spawn reply.
                                            if let Some(pending) = watch_forwarder {
                                                state_clone.spawn_watch_forwarder(pending);
                                            }
                                            if let Some(pending_cfg) = config_watcher {
                                                state_clone.install_config_watcher(pending_cfg);
                                            }
                                            if let Some((terminal_id, sub)) = outcome.pty_stream {
                                                state_clone.spawn_pty_forwarder(terminal_id, sub);
                                            }
                                        }
                                        Err(err) => {
                                            send_control_error(&state_clone.writer, req_id, err)
                                                .await
                                        }
                                    }
                                }
                            });
                            guard.insert(
                                req_id,
                                InFlightTask {
                                    handle,
                                    associated_stream_id,
                                    cancel_flag,
                                },
                            );
                            Ok(())
                        }
                        Err(err) => Err(err),
                    }
                }
            };
            if let Err(err) = enqueue_result {
                send_control_error(&state.writer, req_id, err).await;
            }
        }
        FrameKind::CancelRequest => {
            let req_id = frame.id;
            let removed_task = state
                .in_flight
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&req_id);
            let detached_stream_id = state
                .active_download_requests
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&req_id);
            if let Some(task) = removed_task {
                task.cancel_flag.store(true, Ordering::Release);
                task.handle.abort();
                if let Some(stream_id) = task.associated_stream_id.or(detached_stream_id) {
                    state.cancel_stream(stream_id);
                }
                send_control_error(
                    &state.writer,
                    req_id,
                    HelperWireError::Cancelled {
                        message: format!("request {req_id} cancelled by client"),
                    },
                )
                .await;
            } else if let Some(stream_id) = detached_stream_id {
                state.cancel_stream(stream_id);
            }
        }
        FrameKind::CancelStream => {
            state.cancel_stream(frame.id);
        }
        FrameKind::WindowUpdate => match frame.parse_window_update() {
            Ok(delta) => state.writer.credit_stream_window(frame.id, delta),
            Err(err) => {
                send_control_error(
                    &state.writer,
                    0,
                    HelperWireError::ProtocolError {
                        message: format!("invalid WindowUpdate for stream {}: {err}", frame.id),
                    },
                )
                .await;
            }
        },
        FrameKind::StreamData => {
            let tx = state
                .inbound_streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .get(&frame.id)
                .cloned();
            if let Some(tx) = tx {
                let _ = tx.send(InboundStreamEvent::Data(frame.payload)).await;
            }
        }
        FrameKind::StreamEnd => {
            let tx = state
                .inbound_streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&frame.id);
            if let Some(tx) = tx {
                let _ = tx.send(InboundStreamEvent::End).await;
            }
        }
        FrameKind::StreamError => {
            let tx = state
                .inbound_streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&frame.id);
            if let Some(tx) = tx {
                let err = serde_json::from_slice::<HelperWireError>(&frame.payload)
                    .unwrap_or_else(|e| HelperWireError::ProtocolError {
                        message: format!(
                            "malformed stream error payload for stream {}: {e}",
                            frame.id
                        ),
                    });
                let _ = tx.send(InboundStreamEvent::Error(err)).await;
            }
        }
        FrameKind::ControlResponse | FrameKind::ControlError | FrameKind::Event => {
            // Client-bound frame kinds; ignore safely on server.
        }
    }
}

async fn dispatch_request(
    state: &Arc<ServerState>,
    req_id: u64,
    req: ControlRequest,
    pre_registered_rx: Option<(u64, mpsc::Receiver<InboundStreamEvent>)>,
    pre_opened_outbound: Option<(u64, OutboundStreamSender)>,
    cancel_flag: Arc<AtomicBool>,
) -> Result<RequestOutcome, HelperWireError> {
    match req {
        ControlRequest::Hello {
            client_protocol_version,
            config_path_override,
        } => {
            if client_protocol_version != HELPER_PROTOCOL_VERSION {
                return Err(HelperWireError::ProtocolError {
                    message: format!(
                        "protocol version mismatch: helper supports v{HELPER_PROTOCOL_VERSION}, client requested v{client_protocol_version}"
                    ),
                });
            }
            let home = Some(home_dir().to_string_lossy().into_owned());
            let config_override_path = config_path_override
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(expand_tilde_remote);
            state.set_default_config_path_override(config_override_path.clone());
            let resolved_config =
                resolve_polytoken_config_root(config_override_path.as_deref(), None);
            Ok(RequestOutcome::ok(ControlResponse::Hello {
                protocol_version: HELPER_PROTOCOL_VERSION,
                pid: std::process::id(),
                os: std::env::consts::OS.to_string(),
                arch: std::env::consts::ARCH.to_string(),
                home_dir: home,
                config_root: resolved_config
                    .map(|cfg| cfg.config_dir.to_string_lossy().into_owned()),
            }))
        }
        ControlRequest::Ping { nonce } => Ok(RequestOutcome::ok(ControlResponse::Pong { nonce })),
        ControlRequest::Echo { payload } => {
            Ok(RequestOutcome::ok(ControlResponse::Echo { payload }))
        }
        ControlRequest::Sleep { delay_ms } => {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            Ok(RequestOutcome::ok(ControlResponse::Ok))
        }
        ControlRequest::BulkDownloadStart {
            stream_id,
            total_bytes,
            chunk_bytes,
            pattern_byte,
        } => {
            let chunk_size = chunk_bytes
                .map(|c| c as usize)
                .unwrap_or(BULK_CHUNK_BYTES)
                .clamp(1, BULK_CHUNK_BYTES);
            let fill = pattern_byte.unwrap_or(0xAB);
            let mut sender = match pre_opened_outbound {
                Some((id, sender)) if id == stream_id => sender,
                _ => state
                    .writer
                    .open_outbound_stream(stream_id, DEFAULT_STREAM_WINDOW_BYTES, chunk_size)
                    .map_err(|err| HelperWireError::Internal {
                        message: err.to_string(),
                    })?,
            };
            if sender.is_cancelled() {
                return Err(HelperWireError::Cancelled {
                    message: format!("download stream {stream_id} cancelled before start"),
                });
            }

            state
                .active_download_requests
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(req_id, stream_id);
            let cleanup = DownloadRequestCleanup {
                state: Arc::clone(state),
                req_id,
            };

            tokio::spawn(async move {
                let _cleanup = cleanup;
                let chunk = vec![fill; chunk_size];
                let mut remaining = total_bytes;
                while remaining > 0 {
                    let take = remaining.min(chunk_size as u64) as usize;
                    if sender.send_bytes(&chunk[..take]).await.is_err() {
                        return;
                    }
                    remaining -= take as u64;
                }
                let _ = sender.finish(Vec::new());
            });

            Ok(RequestOutcome::ok(ControlResponse::StreamStarted {
                stream_id,
                initial_window: DEFAULT_STREAM_WINDOW_BYTES,
            }))
        }
        ControlRequest::BulkUploadStart {
            stream_id,
            expected_bytes,
        } => {
            let mut rx = match pre_registered_rx {
                Some((id, rx)) if id == stream_id => rx,
                _ => state.register_inbound_stream(stream_id),
            };
            let mut hasher = Sha256::new();
            let mut bytes_received: u64 = 0;
            let mut consumed_since_credit: u32 = 0;

            loop {
                match rx.recv().await {
                    Some(InboundStreamEvent::Data(bytes)) => {
                        hasher.update(&bytes);
                        bytes_received += bytes.len() as u64;
                        let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
                        consumed_since_credit = consumed_since_credit.saturating_add(len);
                        if consumed_since_credit >= STREAM_WINDOW_LOW_WATER {
                            let credit = consumed_since_credit;
                            consumed_since_credit = 0;
                            state
                                .writer
                                .queue_window_update(stream_id, credit)
                                .map_err(|err| {
                                    state.unregister_inbound_stream(stream_id);
                                    HelperWireError::Io {
                                        message: format!(
                                            "failed to queue flow-control window update: {err}"
                                        ),
                                    }
                                })?;
                        }
                    }
                    Some(InboundStreamEvent::End) => {
                        state.unregister_inbound_stream(stream_id);
                        if let Some(expected) = expected_bytes {
                            if bytes_received != expected {
                                return Err(HelperWireError::ProtocolError {
                                    message: format!(
                                        "bulk upload expected {expected} bytes, got {bytes_received}"
                                    ),
                                });
                            }
                        }
                        let digest = hasher.finalize();
                        let mut sha256 = String::with_capacity(digest.len() * 2);
                        for b in digest {
                            let _ = write!(&mut sha256, "{b:02x}");
                        }
                        return Ok(RequestOutcome::ok(ControlResponse::BulkUploadComplete {
                            stream_id,
                            bytes_received,
                            sha256,
                        }));
                    }
                    Some(InboundStreamEvent::Error(err)) => {
                        state.unregister_inbound_stream(stream_id);
                        return Err(err);
                    }
                    Some(InboundStreamEvent::Cancelled) | None => {
                        state.unregister_inbound_stream(stream_id);
                        return Err(HelperWireError::Cancelled {
                            message: format!("upload stream {stream_id} cancelled"),
                        });
                    }
                }
            }
        }
        ControlRequest::FsList { root, rel_path } => {
            let resp = LocalHostFs
                .list(std::path::Path::new(&root), &rel_path)
                .await?;
            Ok(RequestOutcome::ok(ControlResponse::FsList(resp)))
        }
        ControlRequest::FsStat { root, rel_path } => {
            let entry = LocalHostFs
                .stat(std::path::Path::new(&root), &rel_path)
                .await?;
            Ok(RequestOutcome::ok(ControlResponse::FsStat(entry)))
        }
        ControlRequest::FsReadText {
            root,
            rel_path,
            max_bytes,
        } => {
            let bounded_max = max_bytes.map(|m| m.min(MAX_FRAME_SAFE_TEXT_BYTES));
            let resp = LocalHostFs
                .read_text(std::path::Path::new(&root), &rel_path, bounded_max)
                .await?;
            Ok(RequestOutcome::ok(ControlResponse::FsReadText(resp)))
        }
        ControlRequest::FsReadImage {
            root,
            rel_path,
            max_bytes,
        } => {
            let bounded_max = max_bytes.map(|m| m.min(MAX_FRAME_SAFE_IMAGE_BYTES));
            let resp = LocalHostFs
                .read_image(std::path::Path::new(&root), &rel_path, bounded_max)
                .await?;
            Ok(RequestOutcome::ok(ControlResponse::FsReadImage(resp)))
        }
        ControlRequest::FsWriteTextCas {
            root,
            rel_path,
            content,
            expected_sha256,
        } => {
            let resp = LocalHostFs
                .write_text_cas(
                    std::path::Path::new(&root),
                    &rel_path,
                    &content,
                    expected_sha256.as_deref(),
                )
                .await?;
            Ok(RequestOutcome::ok(ControlResponse::FsWriteTextCas(resp)))
        }
        ControlRequest::FsCatalog { root, max_entries } => {
            let resp = LocalHostFs
                .catalog(std::path::Path::new(&root), max_entries)
                .await?;
            Ok(RequestOutcome::ok(ControlResponse::FsCatalog(resp)))
        }
        ControlRequest::FsSearchProjectFiles {
            root,
            query,
            include_ignored,
            limit,
        } => {
            let root_path = PathBuf::from(root);
            let resp = tokio::task::spawn_blocking(move || {
                pt_host::project_search::search_project_files_local(
                    &root_path,
                    &query,
                    include_ignored,
                    limit,
                )
            })
            .await
            .map_err(|err| HelperWireError::Internal {
                message: err.to_string(),
            })??;
            Ok(RequestOutcome::ok(ControlResponse::FsSearchProjectFiles(
                resp,
            )))
        }
        ControlRequest::ResolveTranscriptPaths {
            project_root,
            candidates,
            evidence,
            turn_index,
            prompt_id,
            literal,
        } => {
            let resp = pt_host::file_links::resolve_transcript_paths_with_options(
                "local",
                std::path::Path::new(&project_root),
                &evidence,
                turn_index,
                prompt_id.as_deref(),
                &candidates,
                ResolveTranscriptOptions::remote(literal),
            )
            .await?;
            Ok(RequestOutcome::ok(
                ControlResponse::ResolveTranscriptPaths(resp),
            ))
        }
        ControlRequest::FsWatchStart { root, paths } => {
            let fs_watchers = Arc::clone(&state.fs_watchers);
            let streams = state.streams.clone();
            let root_path = PathBuf::from(root);
            let (resp, sub, watch_cleanup) = tokio::task::spawn_blocking(move || {
                if cancel_flag.load(Ordering::Acquire) {
                    return Err(HelperWireError::Cancelled {
                        message: "FsWatchStart cancelled before creation".to_string(),
                    });
                }
                let resp = fs_watchers.start("local", &root_path, &paths)?;
                let sub = streams.subscribe(&resp.stream_name);
                let cleanup =
                    WatchCleanupGuard::new(Arc::clone(&fs_watchers), resp.watch_id.clone());
                if cancel_flag.load(Ordering::Acquire) {
                    cleanup.stop_now();
                    return Err(HelperWireError::Cancelled {
                        message: "FsWatchStart cancelled during creation".to_string(),
                    });
                }
                Ok::<_, HelperWireError>((resp, sub, cleanup))
            })
            .await
            .map_err(|err| HelperWireError::Internal {
                message: err.to_string(),
            })??;
            let watch_id = resp.watch_id.clone();
            Ok(RequestOutcome {
                response: ControlResponse::FsWatch(resp),
                pty_cleanup: None,
                watch_cleanup: Some(watch_cleanup),
                watch_forwarder: Some(PendingWatchForwarder { watch_id, sub }),
                pty_stream: None,
                config_watcher: None,
            })
        }
        ControlRequest::FsWatchUpdate { watch_id, paths } => {
            let fs_watchers = Arc::clone(&state.fs_watchers);
            tokio::task::spawn_blocking(move || fs_watchers.update(&watch_id, &paths))
                .await
                .map_err(|err| HelperWireError::Internal {
                    message: err.to_string(),
                })??;
            Ok(RequestOutcome::ok(ControlResponse::Ok))
        }
        ControlRequest::FsWatchStop { watch_id } => {
            let fs_watchers = Arc::clone(&state.fs_watchers);
            let stop_id = watch_id.clone();
            tokio::task::spawn_blocking(move || fs_watchers.stop(&stop_id))
                .await
                .map_err(|err| HelperWireError::Internal {
                    message: err.to_string(),
                })??;
            state.stop_watch_forwarder(&watch_id);
            Ok(RequestOutcome::ok(ControlResponse::Ok))
        }
        ControlRequest::PtySpawn {
            session_key,
            project_root,
            cwd,
            cols,
            rows,
        } => {
            let pty_manager = Arc::clone(&state.pty_manager);
            let root = PathBuf::from(project_root);
            let (terminal, pid, pty_cleanup, sub) = tokio::task::spawn_blocking(move || {
                if cancel_flag.load(Ordering::Acquire) {
                    return Err(HelperWireError::Cancelled {
                        message: "PtySpawn cancelled before creation".to_string(),
                    });
                }
                let (info, sub) = pty_manager.create_with_subscription(
                    &session_key,
                    &root,
                    cwd.as_deref(),
                    cols,
                    rows,
                )?;
                let pid = pty_manager.pid(&info.terminal_id);
                let cleanup =
                    PtyCleanupGuard::new(Arc::clone(&pty_manager), info.terminal_id.clone());
                if cancel_flag.load(Ordering::Acquire) {
                    cleanup.close_now();
                    return Err(HelperWireError::Cancelled {
                        message: "PtySpawn cancelled during creation".to_string(),
                    });
                }
                Ok::<_, HelperWireError>((info, pid, cleanup, sub))
            })
            .await
            .map_err(|err| HelperWireError::Internal {
                message: err.to_string(),
            })??;
            let terminal_id = terminal.terminal_id.clone();
            Ok(RequestOutcome {
                response: ControlResponse::PtySpawned {
                    terminal: terminal.into(),
                    pid,
                },
                pty_cleanup: Some(pty_cleanup),
                watch_cleanup: None,
                watch_forwarder: None,
                pty_stream: Some((terminal_id, sub)),
                config_watcher: None,
            })
        }
        ControlRequest::PtyAttach { terminal_id } => {
            let pty_manager = Arc::clone(&state.pty_manager);
            let attached = tokio::task::spawn_blocking(move || pty_manager.attach(&terminal_id))
                .await
                .map_err(|err| HelperWireError::Internal {
                    message: err.to_string(),
                })??;
            Ok(RequestOutcome::ok(ControlResponse::PtyAttach(
                attached.into(),
            )))
        }
        ControlRequest::PtyWrite {
            terminal_id,
            data_base64,
        } => {
            let bytes = BASE64
                .decode(&data_base64)
                .map_err(|err| HelperWireError::InvalidArgument {
                    message: format!("invalid base64: {err}"),
                })?;
            let pty_manager = Arc::clone(&state.pty_manager);
            tokio::task::spawn_blocking(move || pty_manager.write(&terminal_id, &bytes))
                .await
                .map_err(|err| HelperWireError::Internal {
                    message: err.to_string(),
                })??;
            Ok(RequestOutcome::ok(ControlResponse::Ok))
        }
        ControlRequest::PtyResize {
            terminal_id,
            cols,
            rows,
        } => {
            let pty_manager = Arc::clone(&state.pty_manager);
            tokio::task::spawn_blocking(move || pty_manager.resize(&terminal_id, cols, rows))
                .await
                .map_err(|err| HelperWireError::Internal {
                    message: err.to_string(),
                })??;
            Ok(RequestOutcome::ok(ControlResponse::Ok))
        }
        ControlRequest::PtyClose { terminal_id } => {
            let pty_manager = Arc::clone(&state.pty_manager);
            tokio::task::spawn_blocking(move || pty_manager.close(&terminal_id))
                .await
                .map_err(|err| HelperWireError::Internal {
                    message: err.to_string(),
                })??;
            Ok(RequestOutcome::ok(ControlResponse::Ok))
        }
        ControlRequest::PtyList { session_key } => {
            let terminals = state
                .pty_manager
                .list(&session_key)
                .into_iter()
                .map(Into::into)
                .collect();
            Ok(RequestOutcome::ok(ControlResponse::PtyList { terminals }))
        }
        ControlRequest::PromptHistoryRead {
            project_path,
            config_path_override,
        } => {
            let trimmed = project_path.trim();
            if trimmed.is_empty() {
                return Err(HelperWireError::InvalidArgument {
                    message: "project_path must not be empty".to_string(),
                });
            }
            let project = expand_tilde_remote(trimmed);
            let store = state.prompt_history_store(config_path_override.as_deref());
            let budget = state.prompt_history_read_budget;
            let resp =
                tokio::task::spawn_blocking(move || store.read_newest_bounded(&project, budget))
                    .await
                    .map_err(|err| HelperWireError::Internal {
                        message: err.to_string(),
                    })?;
            Ok(RequestOutcome::ok(ControlResponse::PromptHistoryRead(resp)))
        }
        ControlRequest::PromptHistoryAppend {
            project_path,
            prompt,
            entry_id,
            config_path_override,
        } => {
            let trimmed = project_path.trim();
            if trimmed.is_empty() {
                return Err(HelperWireError::InvalidArgument {
                    message: "project_path must not be empty".to_string(),
                });
            }
            let project = expand_tilde_remote(trimmed);
            let store = state.prompt_history_store(config_path_override.as_deref());
            let resp = tokio::task::spawn_blocking(move || {
                store.append_with_entry_id(&project, &prompt, entry_id.as_deref())
            })
            .await
            .map_err(|err| HelperWireError::Internal {
                message: err.to_string(),
            })?
            .map_err(rpc_error_to_wire_error)?;
            Ok(RequestOutcome::ok(ControlResponse::PromptHistoryAppend(
                resp,
            )))
        }
        ControlRequest::ScratchScan { session_dir } => {
            let scratch_dir = expand_tilde_local(&session_dir).join("scratch");
            let artifacts = tokio::task::spawn_blocking(move || {
                pt_client::scan_scratch_artifacts(&scratch_dir)
            })
            .await
            .map_err(|err| HelperWireError::Internal {
                message: err.to_string(),
            })?;
            Ok(RequestOutcome::ok(ControlResponse::ScratchScan {
                artifacts,
            }))
        }
        ControlRequest::ArtifactReadSubasset {
            stream_id,
            project_path,
            declared_cwds,
            session_dir,
            session_id,
            data_path,
            artifact_path,
            subasset_rel_path,
        } => {
            let mut sender = match pre_opened_outbound {
                Some((id, sender)) if id == stream_id => sender,
                _ => state
                    .writer
                    .open_outbound_stream(stream_id, DEFAULT_STREAM_WINDOW_BYTES, BULK_CHUNK_BYTES)
                    .map_err(|err| HelperWireError::Internal {
                        message: err.to_string(),
                    })?,
            };
            if sender.is_cancelled() {
                return Err(HelperWireError::Cancelled {
                    message: format!("artifact stream {stream_id} cancelled before start"),
                });
            }

            let resolved = tokio::task::spawn_blocking(move || {
                let data_dir = data_path
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(expand_tilde_local)
                    .unwrap_or_else(|| home_dir().join(".local/share/polytoken"));
                let session_dir_path = session_dir
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(expand_tilde_local)
                    .unwrap_or_else(|| data_dir.join("sessions-v1").join(&session_id));
                let expanded_project = if project_path.trim().is_empty() {
                    String::new()
                } else {
                    expand_tilde_local(&project_path)
                        .to_string_lossy()
                        .into_owned()
                };
                let expanded_cwds: Vec<PathBuf> = declared_cwds
                    .iter()
                    .filter(|s| !s.trim().is_empty())
                    .map(|s| expand_tilde_local(s))
                    .collect();
                let expanded_artifact_path = if artifact_path.trim() == "~"
                    || artifact_path.trim().starts_with("~/")
                {
                    expand_tilde_local(&artifact_path)
                        .to_string_lossy()
                        .into_owned()
                } else {
                    artifact_path
                };

                let meta = resolve_artifact_policy(&ArtifactResolutionRequest {
                    project_path: &expanded_project,
                    declared_cwds: &expanded_cwds,
                    session_dir: Some(&session_dir_path),
                    session_id: &session_id,
                    data_dir: &data_dir,
                    deny_dirs: &[],
                    raw_path: &expanded_artifact_path,
                })
                .map_err(artifact_policy_err_to_wire)?;

                let target_path = if subasset_rel_path.is_empty() {
                    meta.policy.path.clone()
                } else {
                    resolve_subasset(&meta.policy, &subasset_rel_path).map_err(|err| match err {
                        SubassetError::Denied => HelperWireError::PathOutsideRoot {
                            message: "subasset path is outside allowed roots".to_string(),
                        },
                        SubassetError::Missing => HelperWireError::NotFound {
                            message: "subasset not found".to_string(),
                        },
                    })?
                };

                let file = std::fs::File::open(&target_path).map_err(|err| {
                    if err.kind() == std::io::ErrorKind::NotFound {
                        HelperWireError::NotFound {
                            message: err.to_string(),
                        }
                    } else if err.kind() == std::io::ErrorKind::PermissionDenied {
                        HelperWireError::PermissionDenied {
                            message: err.to_string(),
                        }
                    } else {
                        HelperWireError::Io {
                            message: err.to_string(),
                        }
                    }
                })?;
                let file_meta = file.metadata().map_err(|err| HelperWireError::Io {
                    message: err.to_string(),
                })?;
                if !file_meta.is_file() {
                    return Err(HelperWireError::NotAFile {
                        message: "artifact target is not a regular file".to_string(),
                    });
                }
                if file_meta.len() > MAX_ARTIFACT_BYTES as u64 {
                    return Err(HelperWireError::FileTooLarge {
                        size: file_meta.len(),
                        max_bytes: MAX_ARTIFACT_BYTES as u64,
                        message: format!(
                            "artifact size {} exceeds limit of {MAX_ARTIFACT_BYTES} bytes",
                            file_meta.len()
                        ),
                    });
                }
                Ok::<_, HelperWireError>((meta, file))
            })
            .await
            .map_err(|err| {
                state.writer.cancel_outbound_stream(stream_id);
                HelperWireError::Internal {
                    message: err.to_string(),
                }
            })?;

            let (meta, std_file) = match resolved {
                Ok(pair) => pair,
                Err(err) => {
                    state.writer.cancel_outbound_stream(stream_id);
                    return Err(err);
                }
            };

            if sender.is_cancelled() || cancel_flag.load(Ordering::Acquire) {
                state.writer.cancel_outbound_stream(stream_id);
                return Err(HelperWireError::Cancelled {
                    message: format!("artifact stream {stream_id} cancelled"),
                });
            }

            let resolved_path = meta.policy.path.to_string_lossy().into_owned();
            let project_rel_path = meta.project_rel_path;
            let is_scratch = meta.is_scratch;

            state
                .active_download_requests
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(req_id, stream_id);
            let cleanup = DownloadRequestCleanup {
                state: Arc::clone(state),
                req_id,
            };

            tokio::spawn(async move {
                let _cleanup = cleanup;
                let mut file = tokio::fs::File::from_std(std_file);
                let mut buf = vec![0u8; BULK_CHUNK_BYTES];
                let mut total_sent: usize = 0;
                loop {
                    match file.read(&mut buf).await {
                        Ok(0) => {
                            let _ = sender.finish(Vec::new());
                            return;
                        }
                        Ok(n) => {
                            total_sent = total_sent.saturating_add(n);
                            if total_sent > MAX_ARTIFACT_BYTES {
                                let _ = sender.fail(HelperWireError::FileTooLarge {
                                    size: total_sent as u64,
                                    max_bytes: MAX_ARTIFACT_BYTES as u64,
                                    message: format!(
                                        "artifact grew past {MAX_ARTIFACT_BYTES} byte limit while streaming"
                                    ),
                                });
                                return;
                            }
                            if sender.send_bytes(&buf[..n]).await.is_err() {
                                return;
                            }
                        }
                        Err(err) => {
                            let _ = sender.fail(HelperWireError::Io {
                                message: format!("failed reading artifact: {err}"),
                            });
                            return;
                        }
                    }
                }
            });

            Ok(RequestOutcome::ok(ControlResponse::ArtifactStreamStarted {
                stream_id,
                initial_window: DEFAULT_STREAM_WINDOW_BYTES,
                resolved_path,
                project_rel_path,
                is_scratch,
            }))
        }
        ControlRequest::ExportSessionStart {
            stream_id,
            session_id,
            format,
            data_path,
            polytoken_bin,
        } => {
            let mut sender = match pre_opened_outbound {
                Some((id, sender)) if id == stream_id => sender,
                _ => state
                    .writer
                    .open_outbound_stream(stream_id, DEFAULT_STREAM_WINDOW_BYTES, BULK_CHUNK_BYTES)
                    .map_err(|err| HelperWireError::Internal {
                        message: err.to_string(),
                    })?,
            };
            if sender.is_cancelled() {
                return Err(HelperWireError::Cancelled {
                    message: format!("export stream {stream_id} cancelled before start"),
                });
            }

            let ext = match format.as_str() {
                "html" => "html",
                "tar" => "tar.gz",
                other => {
                    state.writer.cancel_outbound_stream(stream_id);
                    return Err(HelperWireError::InvalidArgument {
                        message: format!("unsupported export format: {other:?}"),
                    });
                }
            };
            if session_id.trim().is_empty()
                || session_id.contains('/')
                || session_id.contains('\\')
                || session_id.contains('\0')
                || session_id.contains("..")
            {
                state.writer.cancel_outbound_stream(stream_id);
                return Err(HelperWireError::InvalidArgument {
                    message: format!("invalid session_id for export: {session_id:?}"),
                });
            }

            let temp_guard = match create_private_export_dir() {
                Ok(guard) => guard,
                Err(err) => {
                    state.writer.cancel_outbound_stream(stream_id);
                    return Err(HelperWireError::Io {
                        message: format!("failed to create private export temp dir: {err}"),
                    });
                }
            };
            let output_path = temp_guard.path().join(format!("{session_id}.{ext}"));

            let bin = polytoken_bin
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("polytoken")
                .to_string();
            let expanded_bin = if bin == "~" || bin.starts_with("~/") {
                expand_tilde_local(&bin).to_string_lossy().into_owned()
            } else {
                pt_fleet::resolve_executable(std::path::Path::new(&bin), "polytoken")
                    .to_string_lossy()
                    .into_owned()
            };

            let script = format!(
                "{REMOTE_PATH_EXPORT_PREFIX}exec \"$1\" export-session \"$2\" --format \"$3\" --output-file \"$4\" --force"
            );
            let mut cmd = tokio::process::Command::new("/bin/sh");
            cmd.arg("-c")
                .arg(&script)
                .arg("sh")
                .arg(&expanded_bin)
                .arg(&session_id)
                .arg(&format)
                .arg(&output_path)
                .stdin(std::process::Stdio::null())
                .kill_on_drop(true);
            if let Some(dp) = data_path.as_deref().filter(|s| !s.trim().is_empty()) {
                cmd.env("POLYTOKEN_DATA_PATH", expand_tilde_local(dp));
            }

            let output = match cmd.output().await {
                Ok(out) => out,
                Err(err) => {
                    state.writer.cancel_outbound_stream(stream_id);
                    drop(temp_guard);
                    return Err(HelperWireError::Io {
                        message: format!("failed to spawn polytoken export-session: {err}"),
                    });
                }
            };
            if cancel_flag.load(Ordering::Acquire) || sender.is_cancelled() {
                state.writer.cancel_outbound_stream(stream_id);
                drop(temp_guard);
                return Err(HelperWireError::Cancelled {
                    message: format!("export stream {stream_id} cancelled"),
                });
            }
            if !output.status.success() {
                state.writer.cancel_outbound_stream(stream_id);
                drop(temp_guard);
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let detail = if stderr.is_empty() {
                    format!(
                        "polytoken export-session exited with status {:?}",
                        output.status.code()
                    )
                } else {
                    format!("polytoken export-session failed: {stderr}")
                };
                return Err(HelperWireError::Io { message: detail });
            }

            let mut file = match tokio::fs::File::open(&output_path).await {
                Ok(f) => f,
                Err(err) => {
                    state.writer.cancel_outbound_stream(stream_id);
                    drop(temp_guard);
                    return Err(HelperWireError::Io {
                        message: format!(
                            "polytoken export-session did not produce {}: {err}",
                            output_path.display()
                        ),
                    });
                }
            };

            state
                .active_download_requests
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(req_id, stream_id);
            let cleanup = DownloadRequestCleanup {
                state: Arc::clone(state),
                req_id,
            };

            tokio::spawn(async move {
                let _cleanup = cleanup;
                // TempExportDirGuard stays alive until streaming completes, errors, or is cancelled.
                let _cleanup_guard = temp_guard;
                let mut buf = vec![0u8; BULK_CHUNK_BYTES];
                loop {
                    match file.read(&mut buf).await {
                        Ok(0) => {
                            let _ = sender.finish(Vec::new());
                            return;
                        }
                        Ok(n) => {
                            if sender.send_bytes(&buf[..n]).await.is_err() {
                                return;
                            }
                        }
                        Err(err) => {
                            let _ = sender.fail(HelperWireError::Io {
                                message: format!("failed reading export file: {err}"),
                            });
                            return;
                        }
                    }
                }
            });

            Ok(RequestOutcome::ok(ControlResponse::StreamStarted {
                stream_id,
                initial_window: DEFAULT_STREAM_WINDOW_BYTES,
            }))
        }
        ControlRequest::UploadAttachmentStart {
            stream_id,
            session_dir,
            filename,
            expected_bytes,
        } => {
            let mut rx = match pre_registered_rx {
                Some((id, rx)) if id == stream_id => rx,
                _ => state.register_inbound_stream(stream_id),
            };
            let writer_slot: Arc<Mutex<Option<LocalAttachmentWriter>>> = Arc::new(Mutex::new(None));
            let create_session_dir = PathBuf::from(session_dir);
            let create_filename = filename;
            let create_slot = Arc::clone(&writer_slot);
            let create_res = tokio::task::spawn_blocking(move || {
                let writer =
                    LocalAttachmentWriter::create(&create_session_dir, &create_filename, expected_bytes)?;
                *create_slot
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(writer);
                Ok::<_, pt_host::AttachmentUploadError>(())
            })
            .await
            .map_err(|err| HelperWireError::Internal {
                message: err.to_string(),
            })?;
            if let Err(err) = create_res {
                state.unregister_inbound_stream(stream_id);
                return Err(err.into());
            }

            let mut consumed_since_credit: u32 = 0;
            loop {
                match rx.recv().await {
                    Some(InboundStreamEvent::Data(bytes)) => {
                        let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
                        let write_slot = Arc::clone(&writer_slot);
                        let write_res = tokio::task::spawn_blocking(move || {
                            let mut guard = write_slot
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            let writer = guard.as_mut().ok_or_else(|| {
                                pt_host::AttachmentUploadError::Io(std::io::Error::other(
                                    "attachment writer missing",
                                ))
                            })?;
                            writer.write_chunk(&bytes)
                        })
                        .await
                        .map_err(|err| HelperWireError::Internal {
                            message: err.to_string(),
                        })?;
                        if let Err(err) = write_res {
                            state.unregister_inbound_stream(stream_id);
                            writer_slot
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner())
                                .take();
                            let _ = state.writer.queue_cancel_stream(stream_id);
                            return Err(err.into());
                        }
                        consumed_since_credit = consumed_since_credit.saturating_add(len);
                        if consumed_since_credit >= STREAM_WINDOW_LOW_WATER {
                            let credit = consumed_since_credit;
                            consumed_since_credit = 0;
                            state
                                .writer
                                .queue_window_update(stream_id, credit)
                                .map_err(|err| {
                                    state.unregister_inbound_stream(stream_id);
                                    writer_slot
                                        .lock()
                                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                                        .take();
                                    HelperWireError::Io {
                                        message: format!(
                                            "failed to queue flow-control window update: {err}"
                                        ),
                                    }
                                })?;
                        }
                    }
                    Some(InboundStreamEvent::End) => {
                        state.unregister_inbound_stream(stream_id);
                        let finish_slot = Arc::clone(&writer_slot);
                        let result = tokio::task::spawn_blocking(move || {
                            let writer = finish_slot
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner())
                                .take()
                                .ok_or_else(|| {
                                    pt_host::AttachmentUploadError::Io(std::io::Error::other(
                                        "attachment writer missing",
                                    ))
                                })?;
                            writer.finish()
                        })
                        .await
                        .map_err(|err| HelperWireError::Internal {
                            message: err.to_string(),
                        })??;
                        return Ok(RequestOutcome::ok(
                            ControlResponse::UploadAttachmentComplete {
                                rel_path: result.rel_path,
                                bytes_written: result.bytes_written,
                                sha256: result.sha256,
                            },
                        ));
                    }
                    Some(InboundStreamEvent::Error(err)) => {
                        state.unregister_inbound_stream(stream_id);
                        writer_slot
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .take();
                        return Err(err);
                    }
                    Some(InboundStreamEvent::Cancelled) | None => {
                        state.unregister_inbound_stream(stream_id);
                        writer_slot
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .take();
                        return Err(HelperWireError::Cancelled {
                            message: format!("attachment upload stream {stream_id} cancelled"),
                        });
                    }
                }
            }
        }
        ControlRequest::ConfigWatchStart {
            config_path_override,
            debounce_ms,
        } => {
            let resolved = state.resolve_config_root(config_path_override.as_deref());
            let Some(resolved) = resolved else {
                state.stop_config_watcher_async();
                return Ok(RequestOutcome::ok(ControlResponse::ConfigWatchStarted {
                    status: ConfigWatcherStatus::disabled(),
                    fingerprint: None,
                }));
            };
            let debounce = debounce_ms
                .map(|ms| Duration::from_millis(ms.max(10)))
                .unwrap_or(DEFAULT_CONFIG_WATCH_DEBOUNCE);
            let config_path_str = resolved.config_file.to_string_lossy().into_owned();
            let (events_tx, events_rx) = mpsc::unbounded_channel::<HelperEvent>();
            let gen_tx = events_tx.clone();
            let gen_path = config_path_str.clone();
            let status_tx = events_tx;

            let started = tokio::task::spawn_blocking(move || {
                if cancel_flag.load(Ordering::Acquire) {
                    return Err(HelperWireError::Cancelled {
                        message: "ConfigWatchStart cancelled before creation".to_string(),
                    });
                }
                let config_file = resolved.config_file;
                let watcher_res = ConfigWatcherHandle::start_with_fingerprint(
                    resolved.config_dir,
                    config_file.clone(),
                    debounce,
                    move |generation, fingerprint| {
                        let _ = gen_tx.send(HelperEvent::ConfigChanged {
                            config_path: Some(gen_path.clone()),
                            generation,
                            fingerprint: Some(fingerprint),
                        });
                    },
                    move |status| {
                        let _ = status_tx.send(HelperEvent::ConfigWatchStatus { status });
                    },
                );
                if cancel_flag.load(Ordering::Acquire) {
                    drop(watcher_res);
                    return Err(HelperWireError::Cancelled {
                        message: "ConfigWatchStart cancelled during creation".to_string(),
                    });
                }
                match watcher_res {
                    Ok((handle, initial_fingerprint)) => {
                        Ok::<_, HelperWireError>((initial_fingerprint, Ok(handle)))
                    }
                    Err(err_msg) => {
                        let fallback_fingerprint = compute_config_fingerprint(&config_file);
                        Ok::<_, HelperWireError>((fallback_fingerprint, Err(err_msg)))
                    }
                }
            })
            .await
            .map_err(|err| HelperWireError::Internal {
                message: err.to_string(),
            })??;

            let (initial_fingerprint, watcher_res) = started;
            match watcher_res {
                Ok(handle) => Ok(RequestOutcome {
                    response: ControlResponse::ConfigWatchStarted {
                        status: ConfigWatcherStatus::active(config_path_str),
                        fingerprint: Some(initial_fingerprint),
                    },
                    pty_cleanup: None,
                    watch_cleanup: None,
                    watch_forwarder: None,
                    pty_stream: None,
                    config_watcher: Some(PendingConfigWatcher { handle, events_rx }),
                }),
                Err(err_msg) => {
                    state.stop_config_watcher_async();
                    Ok(RequestOutcome::ok(ControlResponse::ConfigWatchStarted {
                        status: ConfigWatcherStatus::failed(Some(config_path_str), err_msg),
                        fingerprint: Some(initial_fingerprint),
                    }))
                }
            }
        }
        ControlRequest::ConfigWatchStop => {
            state.stop_config_watcher_async();
            Ok(RequestOutcome::ok(ControlResponse::Ok))
        }
        ControlRequest::ConfigFingerprint {
            config_path_override,
        } => {
            let resolved = state.resolve_config_root(config_path_override.as_deref());
            let Some(resolved) = resolved else {
                return Ok(RequestOutcome::ok(ControlResponse::ConfigFingerprint {
                    config_path: None,
                    fingerprint: None,
                }));
            };
            let config_path_str = resolved.config_file.to_string_lossy().into_owned();
            let fingerprint = tokio::task::spawn_blocking(move || {
                compute_config_fingerprint(&resolved.config_file)
            })
            .await
            .map_err(|err| HelperWireError::Internal {
                message: err.to_string(),
            })?;
            Ok(RequestOutcome::ok(ControlResponse::ConfigFingerprint {
                config_path: Some(config_path_str),
                fingerprint: Some(fingerprint),
            }))
        }
    }
}

fn expand_tilde_remote(raw: &str) -> PathBuf {
    if raw == "~" {
        home_dir()
    } else if let Some(rest) = raw.strip_prefix("~/") {
        home_dir().join(rest)
    } else {
        PathBuf::from(raw)
    }
}

fn rpc_error_to_wire_error(err: RpcError) -> HelperWireError {
    match err.code.as_str() {
        "unsupported_remote" => HelperWireError::Unsupported {
            message: err.message,
        },
        "invalid_argument" => HelperWireError::InvalidArgument {
            message: err.message,
        },
        "io_error" => HelperWireError::Io {
            message: err.message,
        },
        _ => HelperWireError::Internal {
            message: err.message,
        },
    }
}

async fn forward_watch_events(
    state: Arc<ServerState>,
    watch_id: String,
    mut sub: StreamSubscription,
) {
    while let Some(frame) = sub.recv().await {
        let event = match frame {
            StreamFrame::Json { data, .. } => match serde_json::from_value::<FsWatchEvent>(data) {
                Ok(payload) => HelperEvent::FsWatch {
                    watch_id: watch_id.clone(),
                    payload,
                },
                Err(_) => HelperEvent::FsWatchOverflowRescan {
                    watch_id: watch_id.clone(),
                },
            },
            StreamFrame::Overflow { .. } => HelperEvent::FsWatchOverflowRescan {
                watch_id: watch_id.clone(),
            },
            StreamFrame::Bytes { .. } => continue,
            StreamFrame::Closed { .. } => break,
        };

        if let Ok(wire_frame) = Frame::json(FrameKind::Event, 0, &event) {
            if state.writer.send_high(wire_frame).await.is_err() {
                break;
            }
        }
    }
}

async fn send_control_response(writer: &FrameWriter, req_id: u64, resp: &ControlResponse) {
    match Frame::json(FrameKind::ControlResponse, req_id, resp) {
        Ok(frame) => {
            if let Err(WriteQueueError::Protocol(ProtocolError::FrameTooLarge {
                length,
                max_bytes,
            })) = writer.send_high(frame).await
            {
                send_control_error(
                    writer,
                    req_id,
                    HelperWireError::FrameTooLarge {
                        length: u64::from(length),
                        max_bytes: max_bytes as u64,
                        message: format!(
                            "control response payload ({length} bytes) exceeds maximum frame size ({max_bytes} bytes)"
                        ),
                    },
                )
                .await;
            }
        }
        Err(err) => {
            send_control_error(
                writer,
                req_id,
                HelperWireError::Internal {
                    message: format!("failed to serialize control response: {err}"),
                },
            )
            .await;
        }
    }
}

async fn send_control_error(writer: &FrameWriter, req_id: u64, err: HelperWireError) {
    if let Ok(frame) = Frame::json(FrameKind::ControlError, req_id, &err) {
        if let Err(WriteQueueError::Protocol(ProtocolError::FrameTooLarge {
            length,
            max_bytes,
        })) = writer.send_high(frame).await
        {
            let fallback = HelperWireError::FrameTooLarge {
                length: u64::from(length),
                max_bytes: max_bytes as u64,
                message: "error response exceeds maximum frame size".to_string(),
            };
            if let Ok(fallback_frame) = Frame::json(FrameKind::ControlError, req_id, &fallback) {
                let _ = writer.send_high(fallback_frame).await;
            }
        }
    }
}

fn artifact_policy_err_to_wire(err: ArtifactPolicyError) -> HelperWireError {
    match err {
        ArtifactPolicyError::InvalidPath(message) => HelperWireError::InvalidPath { message },
        ArtifactPolicyError::AccessDenied(message) => HelperWireError::PathOutsideRoot { message },
        ArtifactPolicyError::NotFound(message) => HelperWireError::NotFound { message },
        ArtifactPolicyError::ReadFailed(message) => HelperWireError::Io { message },
    }
}

struct TempExportDirGuard(PathBuf);

impl TempExportDirGuard {
    fn path(&self) -> &std::path::Path {
        &self.0
    }
}

impl Drop for TempExportDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn create_private_export_dir() -> std::io::Result<TempExportDirGuard> {
    let dir = std::env::temp_dir().join(format!(
        "pt-ssh-export-{}-{}",
        std::process::id(),
        Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(TempExportDirGuard(dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancel_download_before_producer_opens_leaves_no_stuck_producer() {
        let (mut reader_end, writer_end) = tokio::io::duplex(4096);
        let (writer, writer_handle) = FrameWriter::spawn(writer_end, MAX_FRAME_BYTES);
        let state = Arc::new(ServerState::new(writer.clone()));

        let req_frame = Frame::json(
            FrameKind::ControlRequest,
            10,
            &ControlRequest::BulkDownloadStart {
                stream_id: 42,
                total_bytes: 10 * 1024 * 1024,
                chunk_bytes: Some(BULK_CHUNK_BYTES as u32),
                pattern_byte: Some(0x55),
            },
        )
        .expect("encode BulkDownloadStart");

        // Dispatch BulkDownloadStart and IMMEDIATELY cancel stream 42 before yielding so the
        // spawned handler has not yet opened or run its producer task.
        handle_inbound_frame(&state, req_frame).await;
        handle_inbound_frame(&state, Frame::cancel_stream(42)).await;

        // The outbound stream must be gone immediately, with zero stuck producers.
        assert_eq!(state.writer.active_outbound_stream_count(), 0);

        // The control request should resolve promptly with Cancelled and emit no StreamData.
        let resp_frame = tokio::time::timeout(
            Duration::from_secs(2),
            read_frame(&mut reader_end, MAX_FRAME_BYTES),
        )
        .await
        .expect("read response timeout")
        .expect("read response")
        .expect("response frame present");
        assert_eq!(resp_frame.kind, FrameKind::ControlError);
        assert_eq!(resp_frame.id, 10);
        let wire_err: HelperWireError =
            serde_json::from_slice(&resp_frame.payload).expect("decode wire error");
        assert!(
            matches!(wire_err, HelperWireError::Cancelled { .. }),
            "expected Cancelled error, got: {wire_err:?}"
        );
        assert_eq!(state.writer.active_outbound_stream_count(), 0);

        state.shutdown();
        drop(state);
        drop(writer);
        let _ = tokio::time::timeout(Duration::from_secs(2), writer_handle).await;
    }

    #[tokio::test]
    async fn cancel_request_while_stream_started_is_in_flight_terminates_download_producer() {
        let (mut reader_end, writer_end) = tokio::io::duplex(64 * 1024);
        let (writer, writer_handle) = FrameWriter::spawn(writer_end, MAX_FRAME_BYTES);
        let state = Arc::new(ServerState::new(writer.clone()));

        // Start a 10 MiB download (far larger than the 256 KiB initial window, so the detached
        // producer will block waiting for WindowUpdate unless cancelled).
        let req_frame = Frame::json(
            FrameKind::ControlRequest,
            11,
            &ControlRequest::BulkDownloadStart {
                stream_id: 77,
                total_bytes: 10 * 1024 * 1024,
                chunk_bytes: Some(BULK_CHUNK_BYTES as u32),
                pattern_byte: Some(0xEE),
            },
        )
        .expect("encode BulkDownloadStart");
        handle_inbound_frame(&state, req_frame).await;

        // Wait until the helper has already detached the producer, removed request 11 from
        // `in_flight`, and emitted `ControlResponse::StreamStarted`.
        let started_frame = tokio::time::timeout(
            Duration::from_secs(2),
            read_frame(&mut reader_end, MAX_FRAME_BYTES),
        )
        .await
        .expect("read StreamStarted timeout")
        .expect("read StreamStarted")
        .expect("StreamStarted frame present");
        assert_eq!(started_frame.kind, FrameKind::ControlResponse);
        assert_eq!(started_frame.id, 11);
        let resp: ControlResponse =
            serde_json::from_slice(&started_frame.payload).expect("decode StreamStarted");
        assert!(matches!(
            resp,
            ControlResponse::StreamStarted { stream_id: 77, .. }
        ));
        assert_eq!(state.writer.active_outbound_stream_count(), 1);

        // Simulate the client cancelling request 11 while `StreamStarted` was in flight:
        // only `CancelRequest(11)` arrives (no `CancelStream(77)`).
        handle_inbound_frame(&state, Frame::cancel_request(11)).await;

        // The detached download producer must be cancelled immediately and clean up its mapping.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let active_streams = state.writer.active_outbound_stream_count();
            let active_reqs = state
                .active_download_requests
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .len();
            if active_streams == 0 && active_reqs == 0 {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "detached download producer leaked after CancelRequest (active_streams={active_streams}, active_reqs={active_reqs})"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        state.shutdown();
        drop(state);
        drop(writer);
        let _ = tokio::time::timeout(Duration::from_secs(2), writer_handle).await;
    }

    #[tokio::test]
    async fn helper_client_cancel_request_while_stream_started_in_flight_emits_ordered_cancel_stream() {
        let (client_read, mut server_write) = tokio::io::duplex(64 * 1024);
        let (mut server_read, client_write) = tokio::io::duplex(64 * 1024);

        pt_host::write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
            .await
            .expect("write ready marker");

        let client = pt_host::HelperClient::connect(client_read, client_write)
            .await
            .expect("connect client");
        let (server_writer, server_writer_handle) = FrameWriter::spawn(server_write, MAX_FRAME_BYTES);
        let state = Arc::new(ServerState::new(server_writer.clone()));

        let stream_id = client.allocate_stream_id();
        let mut inbound = client.register_inbound_stream(stream_id);
        let req = client
            .start_request(ControlRequest::BulkDownloadStart {
                stream_id,
                total_bytes: 10 * 1024 * 1024,
                chunk_bytes: Some(BULK_CHUNK_BYTES as u32),
                pattern_byte: Some(0xAA),
            })
            .await
            .expect("start download");

        // Helper receives BulkDownloadStart, detaches the producer, and queues StreamStarted
        // (which is now in flight to the client).
        let start_frame = read_frame(&mut server_read, MAX_FRAME_BYTES)
            .await
            .expect("read start")
            .expect("start frame");
        handle_inbound_frame(&state, start_frame).await;

        // Wait until the helper has detached the download stream.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while state
            .active_download_requests
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_empty()
        {
            assert!(tokio::time::Instant::now() < deadline, "download did not start");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        // Client cancels via InFlightRequest::cancel() while StreamStarted is in flight,
        // polls inbound.next_chunk() (which marks `finished = true` so drop won't send
        // CancelStream), and drops the receiver.
        req.cancel().await.expect("cancel download request");
        let chunk_res = tokio::time::timeout(Duration::from_secs(2), inbound.next_chunk())
            .await
            .expect("next_chunk timeout");
        assert!(matches!(chunk_res, Err(pt_host::HelperClientError::Cancelled)));
        drop(inbound);

        // Drain the client's CancelRequest + ordered CancelStream frames into the helper.
        let f1 = tokio::time::timeout(
            Duration::from_secs(2),
            read_frame(&mut server_read, MAX_FRAME_BYTES),
        )
        .await
        .expect("read cancel 1 timeout")
        .expect("read cancel 1")
        .expect("cancel 1 frame");
        assert_eq!(f1.kind, FrameKind::CancelRequest);
        assert_eq!(f1.id, req.id());
        handle_inbound_frame(&state, f1).await;

        let f2 = tokio::time::timeout(
            Duration::from_secs(2),
            read_frame(&mut server_read, MAX_FRAME_BYTES),
        )
        .await
        .expect("read cancel 2 timeout")
        .expect("read cancel 2")
        .expect("cancel 2 frame");
        assert_eq!(f2.kind, FrameKind::CancelStream);
        assert_eq!(f2.id, stream_id);
        handle_inbound_frame(&state, f2).await;

        // Verify the helper-side download producer terminated cleanly without leaking.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let active_streams = state.writer.active_outbound_stream_count();
            let active_reqs = state
                .active_download_requests
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .len();
            if active_streams == 0 && active_reqs == 0 {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "detached download producer leaked (active_streams={active_streams}, active_reqs={active_reqs})"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        client.close();
        state.shutdown();
        drop(state);
        drop(server_writer);
        let _ = tokio::time::timeout(Duration::from_secs(2), server_writer_handle).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pty_cleanup_guard_closes_pty_when_spawn_blocking_waiter_is_aborted() {
        struct TempDirGuard(PathBuf);
        impl Drop for TempDirGuard {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        let unique_suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "pt-ssh-helper-pty-guard-{}-{unique_suffix}",
            std::process::id()
        ));
        let home = root.join("home");
        let xdg_config = root.join("xdg-config");
        let xdg_data = root.join("xdg-data");
        let xdg_state = root.join("xdg-state");
        let xdg_cache = root.join("xdg-cache");
        let project = root.join("project");
        for dir in [
            &home,
            &xdg_config,
            &xdg_data,
            &xdg_state,
            &xdg_cache,
            &project,
        ] {
            std::fs::create_dir_all(dir).expect("create isolated test dir");
        }
        let _temp_guard = TempDirGuard(root);

        let streams = StreamHub::default();
        let pty_manager = Arc::new(PtyManager::new(streams));
        pty_manager.set_env_overrides(vec![
            ("HOME".to_string(), home.to_string_lossy().into_owned()),
            (
                "XDG_CONFIG_HOME".to_string(),
                xdg_config.to_string_lossy().into_owned(),
            ),
            (
                "XDG_DATA_HOME".to_string(),
                xdg_data.to_string_lossy().into_owned(),
            ),
            (
                "XDG_STATE_HOME".to_string(),
                xdg_state.to_string_lossy().into_owned(),
            ),
            (
                "XDG_CACHE_HOME".to_string(),
                xdg_cache.to_string_lossy().into_owned(),
            ),
            ("SHELL".to_string(), "/bin/sh".to_string()),
            ("ENV".to_string(), "/dev/null".to_string()),
        ]);

        let cancel_flag = Arc::new(AtomicBool::new(false));
        let (created_tx, created_rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        let (proceed_tx, proceed_rx) = std::sync::mpsc::channel::<()>();

        let mgr_clone = Arc::clone(&pty_manager);
        let project_clone = project.clone();
        let flag_clone = Arc::clone(&cancel_flag);

        // Simulate a PtySpawn task whose async waiter is aborted while spawn_blocking
        // is mid-flight after pty_manager.create() has already registered the PTY.
        let waiter = tokio::spawn(async move {
            let _ = tokio::task::spawn_blocking(move || {
                let info = match mgr_clone.create(
                    "cancel-race-session",
                    &project_clone,
                    None,
                    Some(80),
                    Some(24),
                ) {
                    Ok(info) => info,
                    Err(err) => {
                        let _ = created_tx.send(Err(err.to_string()));
                        return Err(HelperWireError::from(err));
                    }
                };
                let guard = PtyCleanupGuard::new(Arc::clone(&mgr_clone), info.terminal_id.clone());
                let _ = created_tx.send(Ok(()));
                // Wait until the caller aborts the async waiter (or drops proceed_tx on panic).
                let _ = proceed_rx.recv();
                if flag_clone.load(Ordering::Acquire) {
                    guard.close_now();
                    return Err(HelperWireError::Cancelled {
                        message: "cancelled during creation".to_string(),
                    });
                }
                Ok(guard)
            })
            .await;
        });

        tokio::time::timeout(Duration::from_secs(5), created_rx)
            .await
            .expect("PTY creation timed out")
            .expect("spawn_blocking dropped before reporting creation")
            .expect("create pty");
        assert_eq!(
            pty_manager.list("cancel-race-session").len(),
            1,
            "PTY should be registered before cancellation settles"
        );

        // Abort the async waiter and set cancel_flag, then let spawn_blocking finish.
        cancel_flag.store(true, Ordering::Release);
        waiter.abort();
        let _ = waiter.await;
        let _ = proceed_tx.send(());

        // Poll briefly for close_now / Drop cleanup to finish.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            if pty_manager.list("cancel-race-session").is_empty() {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "cancelled PtySpawn leaked a live PTY"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[tokio::test]
    async fn oversized_control_response_returns_typed_frame_too_large_without_wedging() {
        let small_max_frame = 512usize;
        let (mut reader_end, writer_end) = tokio::io::duplex(64 * 1024);
        let (writer, writer_handle) = FrameWriter::spawn(writer_end, small_max_frame);
        let state = Arc::new(ServerState::new(writer.clone()));

        // 1. Send an Echo request whose JSON response exceeds small_max_frame (512 bytes).
        let big_payload = "x".repeat(1024);
        let echo_frame = Frame::json(
            FrameKind::ControlRequest,
            7,
            &ControlRequest::Echo {
                payload: big_payload,
            },
        )
        .expect("encode Echo");
        handle_inbound_frame(&state, echo_frame).await;

        let err_frame = tokio::time::timeout(
            Duration::from_secs(2),
            read_frame(&mut reader_end, MAX_FRAME_BYTES),
        )
        .await
        .expect("oversized response must not hang client")
        .expect("read error frame")
        .expect("error frame present");
        assert_eq!(err_frame.kind, FrameKind::ControlError);
        assert_eq!(err_frame.id, 7);
        let wire_err: HelperWireError =
            serde_json::from_slice(&err_frame.payload).expect("decode FrameTooLarge");
        match wire_err {
            HelperWireError::FrameTooLarge {
                length, max_bytes, ..
            } => {
                assert!(length > small_max_frame as u64);
                assert_eq!(max_bytes, small_max_frame as u64);
            }
            other => panic!("expected FrameTooLarge, got {other:?}"),
        }

        // 2. Subsequent Ping on the same connection must succeed immediately (not wedged).
        let ping_frame =
            Frame::json(FrameKind::ControlRequest, 8, &ControlRequest::Ping { nonce: 99 })
                .expect("encode Ping");
        handle_inbound_frame(&state, ping_frame).await;

        let pong_frame = tokio::time::timeout(
            Duration::from_secs(2),
            read_frame(&mut reader_end, MAX_FRAME_BYTES),
        )
        .await
        .expect("ping after oversized reply must not hang")
        .expect("read pong frame")
        .expect("pong frame present");
        assert_eq!(pong_frame.kind, FrameKind::ControlResponse);
        assert_eq!(pong_frame.id, 8);
        let resp: ControlResponse =
            serde_json::from_slice(&pong_frame.payload).expect("decode Pong");
        assert!(matches!(resp, ControlResponse::Pong { nonce: 99 }));

        state.shutdown();
        drop(state);
        drop(writer);
        let _ = tokio::time::timeout(Duration::from_secs(2), writer_handle).await;
    }

    #[tokio::test]
    async fn prompt_history_read_returns_newest_page_within_budget_without_frame_too_large() {
        let root = std::env::temp_dir().join(format!(
            "pt-helper-history-budget-{}",
            Uuid::new_v4().simple()
        ));
        let project = root.join("proj");
        let cfg_dir = root.join("config");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&cfg_dir).unwrap();

        let store = PromptHistoryStore::new(Some(cfg_dir.join(PROMPT_HISTORY_DIR_NAME)));
        for i in 0..30 {
            store
                .append(&project, &format!("prompt-{i:02}-{}", "a\"\\".repeat(50)))
                .unwrap();
        }
        let history_file = store.history_file_path(&project).unwrap();
        let original_bytes = std::fs::read(&history_file).unwrap();

        let small_max_frame = 2048usize;
        let (mut reader_end, writer_end) = tokio::io::duplex(64 * 1024);
        let (writer, writer_handle) = FrameWriter::spawn(writer_end, small_max_frame);
        let mut raw_state = ServerState::new(writer.clone());
        raw_state.prompt_history_read_budget = small_max_frame;
        let state = Arc::new(raw_state);

        let req_frame = Frame::json(
            FrameKind::ControlRequest,
            11,
            &ControlRequest::PromptHistoryRead {
                project_path: project.to_string_lossy().into_owned(),
                config_path_override: Some(cfg_dir.to_string_lossy().into_owned()),
            },
        )
        .expect("encode PromptHistoryRead");
        handle_inbound_frame(&state, req_frame).await;

        let resp_frame = tokio::time::timeout(
            Duration::from_secs(2),
            read_frame(&mut reader_end, small_max_frame),
        )
        .await
        .expect("PromptHistoryRead timed out")
        .expect("read response frame")
        .expect("response frame present");
        assert_eq!(resp_frame.kind, FrameKind::ControlResponse);
        assert_eq!(resp_frame.id, 11);
        assert!(resp_frame.payload.len() <= small_max_frame);

        let resp: ControlResponse =
            serde_json::from_slice(&resp_frame.payload).expect("decode PromptHistoryRead");
        match resp {
            ControlResponse::PromptHistoryRead(hist) => {
                assert!(!hist.read_only);
                assert!(!hist.entries.is_empty());
                assert!(hist.entries.len() < 30);
                assert!(
                    hist.entries.last().unwrap().starts_with("prompt-29-"),
                    "newest entry must be preserved, got {:?}",
                    hist.entries.last()
                );
            }
            other => panic!("expected PromptHistoryRead, got {other:?}"),
        }

        // File on disk must be untouched.
        assert_eq!(std::fs::read(&history_file).unwrap(), original_bytes);

        state.shutdown();
        drop(state);
        drop(writer);
        let _ = tokio::time::timeout(Duration::from_secs(2), writer_handle).await;
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn pty_forwarder_propagates_stream_overflow_event() {
        let (mut reader_end, writer_end) = tokio::io::duplex(64 * 1024);
        let (writer, writer_handle) = FrameWriter::spawn(writer_end, MAX_FRAME_BYTES);
        let state = Arc::new(ServerState::new(writer.clone()));

        let stream_name = "terminal:term-overflow-1";
        let sub = state.streams.subscribe_with_capacity(stream_name, 2);
        // Fill and overflow the subscriber queue before starting the forwarder.
        for i in 0..5 {
            state
                .streams
                .push_bytes(stream_name, format!("chunk-{i}").as_bytes());
        }
        state.spawn_pty_forwarder("term-overflow-1".to_string(), sub);

        let mut saw_overflow = false;
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Ok(Some(frame)) = read_frame(&mut reader_end, MAX_FRAME_BYTES).await {
                if frame.kind == FrameKind::Event {
                    let ev: HelperEvent = serde_json::from_slice(&frame.payload).unwrap();
                    if let HelperEvent::PtyOverflow {
                        terminal_id,
                        dropped,
                        ..
                    } = ev
                    {
                        assert_eq!(terminal_id, "term-overflow-1");
                        assert!(dropped >= 1);
                        saw_overflow = true;
                        break;
                    }
                }
            }
        })
        .await
        .expect("expected PtyOverflow event");
        assert!(saw_overflow);

        state.shutdown();
        drop(state);
        drop(writer);
        let _ = tokio::time::timeout(Duration::from_secs(2), writer_handle).await;
    }
}

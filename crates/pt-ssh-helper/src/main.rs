//! Slim pure-Rust remote helper (`pt-ssh-helper`) served over SSH stdio.
//!
//! No daemon mode, no listening socket: emits the opening ready marker on stdout,
//! multiplexes length-prefixed binary frames over stdin/stdout, and on stdin EOF
//! kills all spawned PTYs, drops watches, and exits cleanly with status 0.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pt_fleet::{home_dir, resolve_polytoken_config_root};
use pt_host::{
    read_frame, write_ready_marker, ControlRequest, ControlResponse, Frame, FrameKind, FrameWriter,
    FsWatcherManager, HelperWireError, ProtocolError, PtyManager, StreamHub, BULK_CHUNK_BYTES,
    DEFAULT_STREAM_WINDOW_BYTES, HELPER_PROTOCOL_VERSION, MAX_FRAME_BYTES, MAX_IN_FLIGHT_REQUESTS,
    STREAM_WINDOW_LOW_WATER,
};
use sha2::{Digest, Sha256};
use tokio::io::BufReader;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

const INBOUND_UPLOAD_QUEUE_CAPACITY: usize = 32;

enum InboundStreamEvent {
    Data(Vec<u8>),
    End,
    Error(HelperWireError),
    Cancelled,
}

struct ServerState {
    writer: FrameWriter,
    in_flight: Mutex<HashMap<u64, JoinHandle<()>>>,
    inbound_streams: Mutex<HashMap<u64, mpsc::Sender<InboundStreamEvent>>>,
    pty_manager: Arc<PtyManager>,
    _fs_watchers: Arc<FsWatcherManager>,
}

impl ServerState {
    fn new(writer: FrameWriter) -> Self {
        let streams = StreamHub::default();
        let pty_manager = Arc::new(PtyManager::new(streams.clone()));
        let fs_watchers = Arc::new(FsWatcherManager::new(streams));
        Self {
            writer,
            in_flight: Mutex::new(HashMap::new()),
            inbound_streams: Mutex::new(HashMap::new()),
            pty_manager,
            _fs_watchers: fs_watchers,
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

    fn shutdown(&self) {
        let tasks = {
            let mut guard = self
                .in_flight
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::take(&mut *guard)
        };
        for (_, handle) in tasks {
            handle.abort();
        }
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
        // Kill and reap all spawned PTYs before exiting.
        let _ = self.pty_manager.close_all();
        self.writer.mark_closed();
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

            // Pre-register inbound stream synchronously before spawning so immediately
            // following StreamData frames cannot race ahead of the upload task.
            let pre_registered_rx = match &req {
                ControlRequest::BulkUploadStart { stream_id, .. } => {
                    Some((*stream_id, state.register_inbound_stream(*stream_id)))
                }
                _ => None,
            };

            // Hold the in_flight lock across spawn + insert so fast handlers cannot
            // complete and try to remove `req_id` before it is inserted.
            let mut guard = state
                .in_flight
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.len() >= MAX_IN_FLIGHT_REQUESTS {
                drop(guard);
                if let Some((stream_id, _)) = pre_registered_rx {
                    state.unregister_inbound_stream(stream_id);
                }
                send_control_error(
                    &state.writer,
                    req_id,
                    HelperWireError::TooManyInFlight {
                        max_in_flight: MAX_IN_FLIGHT_REQUESTS,
                        message: "helper in-flight request limit reached".to_string(),
                    },
                )
                .await;
                return;
            }

            let state_clone = Arc::clone(state);
            let handle = tokio::spawn(async move {
                let result = dispatch_request(&state_clone, req, pre_registered_rx).await;
                // Remove from in_flight before replying; if already removed by Cancel, do not
                // send a duplicate reply.
                let still_active = state_clone
                    .in_flight
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&req_id)
                    .is_some();
                if still_active {
                    match result {
                        Ok(resp) => send_control_response(&state_clone.writer, req_id, &resp).await,
                        Err(err) => send_control_error(&state_clone.writer, req_id, err).await,
                    }
                }
            });
            guard.insert(req_id, handle);
        }
        FrameKind::Cancel => {
            let target_id = frame.id;
            let removed_task = state
                .in_flight
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&target_id);
            if let Some(handle) = removed_task {
                handle.abort();
                send_control_error(
                    &state.writer,
                    target_id,
                    HelperWireError::Cancelled {
                        message: format!("request {target_id} cancelled by client"),
                    },
                )
                .await;
            }
            state.writer.cancel_outbound_stream(target_id);
            let removed_stream = state
                .inbound_streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&target_id);
            if let Some(tx) = removed_stream {
                let _ = tx.try_send(InboundStreamEvent::Cancelled);
            }
        }
        FrameKind::WindowUpdate => {
            if let Ok(delta) = frame.parse_window_update() {
                state.writer.credit_stream_window(frame.id, delta);
            }
        }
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
                    .unwrap_or_else(|_| HelperWireError::Internal {
                        message: "malformed stream error payload".to_string(),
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
    req: ControlRequest,
    pre_registered_rx: Option<(u64, mpsc::Receiver<InboundStreamEvent>)>,
) -> Result<ControlResponse, HelperWireError> {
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
            let config_override_path = config_path_override.as_deref().map(std::path::Path::new);
            let resolved_config = resolve_polytoken_config_root(config_override_path, None);
            Ok(ControlResponse::Hello {
                protocol_version: HELPER_PROTOCOL_VERSION,
                pid: std::process::id(),
                os: std::env::consts::OS.to_string(),
                arch: std::env::consts::ARCH.to_string(),
                home_dir: home,
                config_root: resolved_config
                    .map(|cfg| cfg.config_dir.to_string_lossy().into_owned()),
            })
        }
        ControlRequest::Ping { nonce } => Ok(ControlResponse::Pong { nonce }),
        ControlRequest::Echo { payload } => Ok(ControlResponse::Echo { payload }),
        ControlRequest::Sleep { delay_ms } => {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            Ok(ControlResponse::Ok)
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
            let mut sender = state
                .writer
                .open_outbound_stream(stream_id, DEFAULT_STREAM_WINDOW_BYTES, chunk_size)
                .map_err(|err| HelperWireError::Internal {
                    message: err.to_string(),
                })?;

            tokio::spawn(async move {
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

            Ok(ControlResponse::StreamStarted {
                stream_id,
                initial_window: DEFAULT_STREAM_WINDOW_BYTES,
            })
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
                            let _ = state
                                .writer
                                .try_send_high(Frame::window_update(stream_id, credit));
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
                        return Ok(ControlResponse::BulkUploadComplete {
                            stream_id,
                            bytes_received,
                            sha256,
                        });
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
        ControlRequest::PtySpawn {
            session_key,
            project_root,
            cwd,
            cols,
            rows,
        } => {
            let pty_manager = Arc::clone(&state.pty_manager);
            let root = PathBuf::from(project_root);
            let (terminal, pid) = tokio::task::spawn_blocking(move || {
                let info = pty_manager.create(&session_key, &root, cwd.as_deref(), cols, rows)?;
                let pid = pty_manager.pid(&info.terminal_id);
                Ok::<_, pt_host::PtyError>((info, pid))
            })
            .await
            .map_err(|err| HelperWireError::Internal {
                message: err.to_string(),
            })??;
            Ok(ControlResponse::PtySpawned { terminal, pid })
        }
        ControlRequest::PtyClose { terminal_id } => {
            let pty_manager = Arc::clone(&state.pty_manager);
            tokio::task::spawn_blocking(move || pty_manager.close(&terminal_id))
                .await
                .map_err(|err| HelperWireError::Internal {
                    message: err.to_string(),
                })??;
            Ok(ControlResponse::Ok)
        }
        ControlRequest::PtyList { session_key } => {
            let terminals = state.pty_manager.list(&session_key);
            Ok(ControlResponse::PtyList { terminals })
        }
        other => Err(HelperWireError::Unsupported {
            message: format!("helper operation not implemented in this slice: {other:?}"),
        }),
    }
}

async fn send_control_response(writer: &FrameWriter, req_id: u64, resp: &ControlResponse) {
    match Frame::json(FrameKind::ControlResponse, req_id, resp) {
        Ok(frame) => {
            let _ = writer.send_high(frame).await;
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
        let _ = writer.send_high(frame).await;
    }
}

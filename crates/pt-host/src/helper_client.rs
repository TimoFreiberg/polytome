//! Async multiplexed client for `pt-ssh-helper` over any `(AsyncRead, AsyncWrite)` transport.
//!
//! Works identically over local child-process pipes (tests) and [`pt_fleet::SshExecStream`] (SSH).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use thiserror::Error;
use tokio::io::{AsyncRead, AsyncWrite, BufReader};
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio::task::JoinHandle;

use crate::protocol::{
    read_frame, read_ready_marker, ControlRequest, ControlResponse, Frame, FrameKind, FrameWriter,
    HelperEvent, HelperWireError, OutboundStreamSender, ProtocolError, WriteQueueError,
    DEFAULT_STREAM_WINDOW_BYTES, HELPER_PROTOCOL_VERSION, MAX_BANNER_BYTES, MAX_FRAME_BYTES,
    MAX_IN_FLIGHT_REQUESTS, STREAM_WINDOW_LOW_WATER,
};

const EVENT_BROADCAST_CAPACITY: usize = 256;
const INBOUND_STREAM_QUEUE_CAPACITY: usize = 32;

/// Configuration for [`HelperClient`].
#[derive(Debug, Clone, Copy)]
pub struct HelperClientConfig {
    pub max_frame_bytes: usize,
    pub max_in_flight: usize,
    pub max_banner_bytes: usize,
    pub initial_stream_window: u32,
}

impl Default for HelperClientConfig {
    fn default() -> Self {
        Self {
            max_frame_bytes: MAX_FRAME_BYTES,
            max_in_flight: MAX_IN_FLIGHT_REQUESTS,
            max_banner_bytes: MAX_BANNER_BYTES,
            initial_stream_window: DEFAULT_STREAM_WINDOW_BYTES,
        }
    }
}

/// Client-side errors returned by [`HelperClient`].
#[derive(Debug, Error)]
pub enum HelperClientError {
    #[error("helper protocol version mismatch: expected v{expected}, got v{actual}")]
    ProtocolMismatch { expected: u32, actual: u32 },
    #[error("protocol error: {0}")]
    Protocol(#[from] ProtocolError),
    #[error("remote helper error: {0}")]
    Remote(#[from] HelperWireError),
    #[error("too many in-flight requests (max {max_in_flight})")]
    TooManyInFlight { max_in_flight: usize },
    #[error("helper connection closed")]
    Disconnected,
    #[error("request cancelled")]
    Cancelled,
    #[error("unexpected response variant (expected {expected})")]
    UnexpectedResponse { expected: &'static str },
}

impl From<WriteQueueError> for HelperClientError {
    fn from(err: WriteQueueError) -> Self {
        match err {
            WriteQueueError::Closed => Self::Disconnected,
            WriteQueueError::StreamCancelled(_) => Self::Cancelled,
            WriteQueueError::Protocol(p) => Self::Protocol(p),
        }
    }
}

#[derive(Debug)]
enum InboundStreamItem {
    Data(Vec<u8>),
    End,
    Error(HelperClientError),
}

struct ClientInner {
    writer: FrameWriter,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<ControlResponse, HelperClientError>>>>,
    inbound_streams: Mutex<HashMap<u64, mpsc::Sender<InboundStreamItem>>>,
    events_tx: broadcast::Sender<HelperEvent>,
    next_request_id: AtomicU64,
    next_stream_id: AtomicU64,
    closed: AtomicBool,
    config: HelperClientConfig,
}

impl ClientInner {
    fn fail_all_pending(&self) {
        self.closed.store(true, Ordering::Release);
        self.writer.mark_closed();
        let pending = {
            let mut guard = self
                .pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::take(&mut *guard)
        };
        for (_, tx) in pending {
            let _ = tx.send(Err(HelperClientError::Disconnected));
        }
        let streams = {
            let mut guard = self
                .inbound_streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::take(&mut *guard)
        };
        for (_, tx) in streams {
            let _ = tx.try_send(InboundStreamItem::Error(HelperClientError::Disconnected));
        }
    }
}

/// Owned exclusively by [`HelperClient`] handles (never by background tasks) so
/// dropping the last client handle tears down reader/writer tasks and closes stdin.
struct ClientLifecycle {
    inner: Arc<ClientInner>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl ClientLifecycle {
    fn shutdown(&self) {
        self.inner.fail_all_pending();
        let tasks = {
            let mut guard = self
                .tasks
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::take(&mut *guard)
        };
        for handle in tasks {
            handle.abort();
        }
    }
}

impl Drop for ClientLifecycle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Async multiplexed client over a duplex connection to `pt-ssh-helper --stdio`.
#[derive(Clone)]
pub struct HelperClient {
    lifecycle: Arc<ClientLifecycle>,
}

/// Handle to an in-flight control request that can be awaited or explicitly cancelled.
pub struct InFlightRequest {
    id: u64,
    rx: oneshot::Receiver<Result<ControlResponse, HelperClientError>>,
    client: HelperClient,
}

impl InFlightRequest {
    pub fn id(&self) -> u64 {
        self.id
    }

    /// Send a `Cancel` frame for this in-flight request.
    pub async fn cancel(&self) -> Result<(), HelperClientError> {
        self.client.cancel(self.id).await
    }

    /// Await the helper's response for this request.
    pub async fn wait(self) -> Result<ControlResponse, HelperClientError> {
        match self.rx.await {
            Ok(res) => res,
            Err(_) => Err(HelperClientError::Disconnected),
        }
    }
}

/// Flow-controlled receiver for an inbound raw-binary stream from `pt-ssh-helper`.
///
/// Automatically sends `WindowUpdate` frames as chunks are consumed so the helper
/// never overruns memory or starves other streams.
pub struct InboundStream {
    stream_id: u64,
    rx: mpsc::Receiver<InboundStreamItem>,
    client: HelperClient,
    consumed_since_credit: u32,
    finished: bool,
}

impl InboundStream {
    pub fn stream_id(&self) -> u64 {
        self.stream_id
    }

    /// Receive the next raw binary chunk, `Ok(None)` on clean `StreamEnd`, or `Err` on failure.
    pub async fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, HelperClientError> {
        if self.finished {
            return Ok(None);
        }
        match self.rx.recv().await {
            Some(InboundStreamItem::Data(bytes)) => {
                let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
                self.consumed_since_credit = self.consumed_since_credit.saturating_add(len);
                if self.consumed_since_credit >= STREAM_WINDOW_LOW_WATER {
                    let credit = self.consumed_since_credit;
                    self.consumed_since_credit = 0;
                    let _ = self
                        .client
                        .lifecycle
                        .inner
                        .writer
                        .try_send_high(Frame::window_update(self.stream_id, credit));
                }
                Ok(Some(bytes))
            }
            Some(InboundStreamItem::End) => {
                self.finished = true;
                self.client.unregister_inbound_stream(self.stream_id);
                Ok(None)
            }
            Some(InboundStreamItem::Error(err)) => {
                self.finished = true;
                self.client.unregister_inbound_stream(self.stream_id);
                Err(err)
            }
            None => {
                self.finished = true;
                self.client.unregister_inbound_stream(self.stream_id);
                Err(HelperClientError::Disconnected)
            }
        }
    }
}

impl Drop for InboundStream {
    fn drop(&mut self) {
        self.client.unregister_inbound_stream(self.stream_id);
        if !self.finished && !self.client.is_closed() {
            let _ = self
                .client
                .lifecycle
                .inner
                .writer
                .try_send_high(Frame::cancel(self.stream_id));
        }
    }
}

impl HelperClient {
    /// Connect over `(reader, writer)` using default protocol limits, waiting for the helper's
    /// opening ready marker and validating [`HELPER_PROTOCOL_VERSION`].
    pub async fn connect<R, W>(reader: R, writer: W) -> Result<Self, HelperClientError>
    where
        R: AsyncRead + Send + Unpin + 'static,
        W: AsyncWrite + Send + Unpin + 'static,
    {
        Self::connect_with_config(reader, writer, HelperClientConfig::default()).await
    }

    /// Connect with custom limits (useful in tests for banner/frame/in-flight caps).
    pub async fn connect_with_config<R, W>(
        reader: R,
        writer: W,
        config: HelperClientConfig,
    ) -> Result<Self, HelperClientError>
    where
        R: AsyncRead + Send + Unpin + 'static,
        W: AsyncWrite + Send + Unpin + 'static,
    {
        let mut buf_reader = BufReader::new(reader);
        read_ready_marker(&mut buf_reader, config.max_banner_bytes)
            .await
            .map_err(|err| match err {
                ProtocolError::ProtocolMismatch { expected, actual } => {
                    HelperClientError::ProtocolMismatch { expected, actual }
                }
                other => HelperClientError::Protocol(other),
            })?;

        let (frame_writer, writer_handle) = FrameWriter::spawn(writer, config.max_frame_bytes);
        let (events_tx, _) = broadcast::channel(EVENT_BROADCAST_CAPACITY);

        let inner = Arc::new(ClientInner {
            writer: frame_writer,
            pending: Mutex::new(HashMap::new()),
            inbound_streams: Mutex::new(HashMap::new()),
            events_tx,
            next_request_id: AtomicU64::new(1),
            next_stream_id: AtomicU64::new(1),
            closed: AtomicBool::new(false),
            config,
        });

        let reader_inner = Arc::clone(&inner);
        let reader_task = tokio::spawn(async move {
            run_reader_loop(buf_reader, reader_inner).await;
        });

        let writer_abort = writer_handle.abort_handle();
        let writer_inner = Arc::clone(&inner);
        let writer_monitor = tokio::spawn(async move {
            let _ = writer_handle.await;
            writer_inner.fail_all_pending();
        });
        let writer_abort_guard = tokio::spawn(async move {
            // Keep a task handle that aborts the underlying writer task when dropped/aborted.
            struct AbortOnDrop(tokio::task::AbortHandle);
            impl Drop for AbortOnDrop {
                fn drop(&mut self) {
                    self.0.abort();
                }
            }
            let _guard = AbortOnDrop(writer_abort);
            std::future::pending::<()>().await;
        });

        let lifecycle = Arc::new(ClientLifecycle {
            inner,
            tasks: Mutex::new(vec![reader_task, writer_monitor, writer_abort_guard]),
        });

        Ok(Self { lifecycle })
    }

    fn inner(&self) -> &Arc<ClientInner> {
        &self.lifecycle.inner
    }

    /// Returns `true` if the underlying transport has closed or failed.
    pub fn is_closed(&self) -> bool {
        self.inner().closed.load(Ordering::Acquire)
    }

    /// Close the client transport immediately, failing all pending requests and streams.
    pub fn close(&self) {
        self.lifecycle.shutdown();
    }

    /// Subscribe to asynchronous server-pushed [`HelperEvent`]s.
    pub fn subscribe_events(&self) -> broadcast::Receiver<HelperEvent> {
        self.inner().events_tx.subscribe()
    }

    /// Allocate a unique client-side stream ID.
    pub fn allocate_stream_id(&self) -> u64 {
        self.inner().next_stream_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Start an in-flight control request and return a handle supporting explicit cancellation.
    pub async fn start_request(
        &self,
        req: ControlRequest,
    ) -> Result<InFlightRequest, HelperClientError> {
        if self.is_closed() {
            return Err(HelperClientError::Disconnected);
        }

        let id = self.inner().next_request_id.fetch_add(1, Ordering::Relaxed);
        let frame = Frame::json(FrameKind::ControlRequest, id, &req)?;
        let (tx, rx) = oneshot::channel();

        {
            let mut pending = self
                .inner()
                .pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if self.is_closed() {
                return Err(HelperClientError::Disconnected);
            }
            if pending.len() >= self.inner().config.max_in_flight {
                return Err(HelperClientError::TooManyInFlight {
                    max_in_flight: self.inner().config.max_in_flight,
                });
            }
            pending.insert(id, tx);
        }

        if let Err(err) = self.inner().writer.send_high(frame).await {
            self.inner()
                .pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&id);
            return Err(err.into());
        }

        Ok(InFlightRequest {
            id,
            rx,
            client: self.clone(),
        })
    }

    /// Send a control RPC request and await its response.
    pub async fn request(
        &self,
        req: ControlRequest,
    ) -> Result<ControlResponse, HelperClientError> {
        self.start_request(req).await?.wait().await
    }

    /// Cancel an in-flight request or stream by ID.
    pub async fn cancel(&self, id: u64) -> Result<(), HelperClientError> {
        self.inner().writer.cancel_outbound_stream(id);
        self.inner().writer.send_high(Frame::cancel(id)).await?;
        Ok(())
    }

    /// Register an inbound flow-controlled stream receiver BEFORE sending the RPC that
    /// starts the remote stream (avoiding any race with early `StreamData` frames).
    pub fn register_inbound_stream(&self, stream_id: u64) -> InboundStream {
        let (tx, rx) = mpsc::channel(INBOUND_STREAM_QUEUE_CAPACITY);
        self.inner()
            .inbound_streams
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(stream_id, tx);
        InboundStream {
            stream_id,
            rx,
            client: self.clone(),
            consumed_since_credit: 0,
            finished: false,
        }
    }

    fn unregister_inbound_stream(&self, stream_id: u64) {
        self.inner()
            .inbound_streams
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&stream_id);
    }

    /// Open a flow-controlled outbound raw-binary stream.
    pub fn open_outbound_stream(
        &self,
        stream_id: u64,
        initial_window: u32,
        chunk_size: usize,
    ) -> Result<OutboundStreamSender, HelperClientError> {
        Ok(self
            .inner()
            .writer
            .open_outbound_stream(stream_id, initial_window, chunk_size)?)
    }

    /// Convenience wrapper for `ControlRequest::Hello`.
    pub async fn hello(
        &self,
        config_path_override: Option<String>,
    ) -> Result<ControlResponse, HelperClientError> {
        self.request(ControlRequest::Hello {
            client_protocol_version: HELPER_PROTOCOL_VERSION,
            config_path_override,
        })
        .await
    }

    /// Convenience wrapper for `ControlRequest::Ping`.
    pub async fn ping(&self, nonce: u64) -> Result<u64, HelperClientError> {
        match self.request(ControlRequest::Ping { nonce }).await? {
            ControlResponse::Pong { nonce } => Ok(nonce),
            _ => Err(HelperClientError::UnexpectedResponse { expected: "pong" }),
        }
    }
}

async fn run_reader_loop<R: AsyncRead + Unpin>(
    mut reader: BufReader<R>,
    inner: Arc<ClientInner>,
) {
    loop {
        let frame = match read_frame(&mut reader, inner.config.max_frame_bytes).await {
            Ok(Some(frame)) => frame,
            Ok(None) => break,
            Err(_) => break,
        };

        match frame.kind {
            FrameKind::ControlResponse => {
                let pending = inner
                    .pending
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&frame.id);
                if let Some(tx) = pending {
                    let parsed = serde_json::from_slice::<ControlResponse>(&frame.payload)
                        .map_err(|err| HelperClientError::Protocol(ProtocolError::Json(err)));
                    let _ = tx.send(parsed);
                }
            }
            FrameKind::ControlError => {
                let pending = inner
                    .pending
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&frame.id);
                if let Some(tx) = pending {
                    let parsed = serde_json::from_slice::<HelperWireError>(&frame.payload)
                        .map_or_else(
                            |err| Err(HelperClientError::Protocol(ProtocolError::Json(err))),
                            |wire_err| Err(HelperClientError::Remote(wire_err)),
                        );
                    let _ = tx.send(parsed);
                }
            }
            FrameKind::StreamData => {
                let tx = inner
                    .inbound_streams
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .get(&frame.id)
                    .cloned();
                if let Some(tx) = tx {
                    if tx.send(InboundStreamItem::Data(frame.payload)).await.is_err() {
                        inner
                            .inbound_streams
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .remove(&frame.id);
                    }
                }
            }
            FrameKind::StreamEnd => {
                let tx = inner
                    .inbound_streams
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&frame.id);
                if let Some(tx) = tx {
                    let _ = tx.send(InboundStreamItem::End).await;
                }
            }
            FrameKind::StreamError => {
                let tx = inner
                    .inbound_streams
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&frame.id);
                if let Some(tx) = tx {
                    let err = serde_json::from_slice::<HelperWireError>(&frame.payload)
                        .map_or_else(
                            |e| HelperClientError::Protocol(ProtocolError::Json(e)),
                            HelperClientError::Remote,
                        );
                    let _ = tx.send(InboundStreamItem::Error(err)).await;
                }
            }
            FrameKind::WindowUpdate => {
                if let Ok(delta) = frame.parse_window_update() {
                    inner.writer.credit_stream_window(frame.id, delta);
                }
            }
            FrameKind::Event => {
                if let Ok(event) = serde_json::from_slice::<HelperEvent>(&frame.payload) {
                    let _ = inner.events_tx.send(event);
                }
            }
            FrameKind::ControlRequest | FrameKind::Cancel => {
                // Server-only inbound frame kinds; ignore safely on client.
            }
        }
    }

    inner.fail_all_pending();
}

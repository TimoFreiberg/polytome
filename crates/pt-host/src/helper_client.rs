//! Async multiplexed client for `pt-ssh-helper` over any `(AsyncRead, AsyncWrite)` transport.
//!
//! Works identically over local child-process pipes (tests) and [`pt_fleet::SshExecStream`] (SSH).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use thiserror::Error;
use tokio::io::{AsyncRead, AsyncWrite, BufReader};
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use tokio::task::JoinHandle;

use crate::protocol::{
    read_frame, read_ready_marker, ControlRequest, ControlResponse, Frame, FrameKind, FrameWriter,
    HelperEvent, HelperWireError, OutboundStreamSender, ProtocolError, WriteQueueError,
    DEFAULT_STREAM_WINDOW_BYTES, HELPER_PROTOCOL_VERSION, MAX_BANNER_BYTES, MAX_FRAME_BYTES,
    MAX_IN_FLIGHT_REQUESTS, STREAM_WINDOW_LOW_WATER,
};

const EVENT_BROADCAST_CAPACITY: usize = 256;
const ERROR_BROADCAST_CAPACITY: usize = 64;
const INBOUND_STREAM_QUEUE_CAPACITY: usize = 32;

/// Default timeout for waiting on the helper's opening ready marker.
pub const DEFAULT_HELPER_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// Default timeout for waiting on a control RPC response.
pub const DEFAULT_HELPER_RPC_TIMEOUT: Duration = Duration::from_secs(30);

/// Configuration for [`HelperClient`].
#[derive(Debug, Clone, Copy)]
pub struct HelperClientConfig {
    pub max_frame_bytes: usize,
    pub max_in_flight: usize,
    pub max_banner_bytes: usize,
    pub initial_stream_window: u32,
    pub connect_timeout: Option<Duration>,
    pub request_timeout: Option<Duration>,
}

impl Default for HelperClientConfig {
    fn default() -> Self {
        Self {
            max_frame_bytes: MAX_FRAME_BYTES,
            max_in_flight: MAX_IN_FLIGHT_REQUESTS,
            max_banner_bytes: MAX_BANNER_BYTES,
            initial_stream_window: DEFAULT_STREAM_WINDOW_BYTES,
            connect_timeout: Some(DEFAULT_HELPER_CONNECT_TIMEOUT),
            request_timeout: Some(DEFAULT_HELPER_RPC_TIMEOUT),
        }
    }
}

/// Observable connection-level protocol or transport error recorded by [`HelperClient`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum HelperConnectionError {
    #[error("protocol decode error on {kind:?} frame (id={id}): {detail}")]
    ProtocolDecode {
        kind: FrameKind,
        id: u64,
        detail: String,
    },
    #[error("frame read error: {detail}")]
    FrameRead { detail: String },
    #[error("unexpected inbound frame {kind:?} (id={id})")]
    UnexpectedFrame { kind: FrameKind, id: u64 },
}

/// Client-side errors returned by [`HelperClient`].
#[derive(Debug, Error)]
pub enum HelperClientError {
    #[error("helper protocol version mismatch: expected v{expected}, got v{actual}")]
    ProtocolMismatch { expected: u32, actual: u32 },
    #[error("protocol error: {0}")]
    Protocol(#[from] ProtocolError),
    #[error("protocol decode error on {kind:?} frame (id={id}): {detail}")]
    ProtocolDecode {
        kind: FrameKind,
        id: u64,
        detail: String,
    },
    #[error("helper connection error: {0}")]
    ConnectionError(#[from] HelperConnectionError),
    #[error("remote helper error: {0}")]
    Remote(#[from] HelperWireError),
    #[error("too many in-flight requests (max {max_in_flight})")]
    TooManyInFlight { max_in_flight: usize },
    #[error("helper connection closed")]
    Disconnected,
    #[error("request cancelled")]
    Cancelled,
    #[error("helper {operation} timed out after {}ms", timeout.as_millis())]
    Timeout {
        operation: &'static str,
        timeout: Duration,
    },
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

struct PendingRequest {
    tx: oneshot::Sender<Result<ControlResponse, HelperClientError>>,
    associated_stream_id: Option<u64>,
}

struct InboundStreamEntry {
    tx: mpsc::Sender<InboundStreamItem>,
    abort_tx: Option<oneshot::Sender<HelperClientError>>,
    cancel_tx: watch::Sender<bool>,
}

impl InboundStreamEntry {
    fn abort(mut self, err: HelperClientError) {
        let _ = self.cancel_tx.send(true);
        if let Some(abort_tx) = self.abort_tx.take() {
            let _ = abort_tx.send(err);
        }
    }

    fn signal_cancel(&self) {
        let _ = self.cancel_tx.send(true);
    }
}

struct ClientInner {
    writer: FrameWriter,
    pending: Mutex<HashMap<u64, PendingRequest>>,
    inbound_streams: Mutex<HashMap<u64, InboundStreamEntry>>,
    events_tx: broadcast::Sender<HelperEvent>,
    errors_tx: broadcast::Sender<HelperConnectionError>,
    closed_tx: watch::Sender<bool>,
    last_error: Mutex<Option<HelperConnectionError>>,
    next_request_id: AtomicU64,
    next_stream_id: AtomicU64,
    closed: AtomicBool,
    config: HelperClientConfig,
}

impl ClientInner {
    fn record_error(&self, err: HelperConnectionError) {
        *self
            .last_error
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(err.clone());
        let _ = self.errors_tx.send(err);
    }

    fn cancel_local_stream(&self, stream_id: u64) {
        self.writer.cancel_outbound_stream(stream_id);
        let entry = self
            .inbound_streams
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&stream_id);
        if let Some(entry) = entry {
            entry.abort(HelperClientError::Cancelled);
        }
    }

    fn cancel_local_request_stream(&self, request_id: u64) -> Option<u64> {
        let stream_id = self
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&request_id)
            .and_then(|req| req.associated_stream_id);
        if let Some(stream_id) = stream_id {
            self.cancel_local_stream(stream_id);
        }
        stream_id
    }

    fn fail_all_pending(&self) {
        self.fail_all_pending_with(None);
    }

    fn fail_all_pending_with(&self, cause: Option<HelperConnectionError>) {
        self.closed.store(true, Ordering::Release);
        let _ = self.closed_tx.send(true);
        self.writer.mark_closed();
        let pending = {
            let mut guard = self
                .pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::take(&mut *guard)
        };
        for (_, req) in pending {
            let err = match &cause {
                Some(conn_err) => HelperClientError::ConnectionError(conn_err.clone()),
                None => HelperClientError::Disconnected,
            };
            let _ = req.tx.send(Err(err));
        }
        let streams = {
            let mut guard = self
                .inbound_streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::take(&mut *guard)
        };
        for (_, entry) in streams {
            let err = match &cause {
                Some(conn_err) => HelperClientError::ConnectionError(conn_err.clone()),
                None => HelperClientError::Disconnected,
            };
            entry.abort(err);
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
    associated_stream_id: Option<u64>,
    rx: oneshot::Receiver<Result<ControlResponse, HelperClientError>>,
    client: HelperClient,
}

impl InFlightRequest {
    pub fn id(&self) -> u64 {
        self.id
    }

    /// Send a `CancelRequest` frame for this in-flight request and perform local stream
    /// cleanup (plus an ordered `CancelStream` if an associated stream exists) without
    /// affecting unrelated IDs.
    pub async fn cancel(&self) -> Result<(), HelperClientError> {
        if let Some(stream_id) = self.associated_stream_id {
            self.client.inner().cancel_local_stream(stream_id);
        }
        self.client.cancel_request(self.id).await?;
        if let Some(stream_id) = self.associated_stream_id {
            self.client
                .inner()
                .writer
                .queue_cancel_stream(stream_id)?;
        }
        Ok(())
    }

    /// Await the helper's response for this request.
    pub async fn wait(mut self) -> Result<ControlResponse, HelperClientError> {
        let rx = (&mut self.rx).await;
        match rx {
            Ok(res) => res,
            Err(_) => Err(HelperClientError::Disconnected),
        }
    }
}

impl Drop for InFlightRequest {
    fn drop(&mut self) {
        self.client
            .inner()
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&self.id);
    }
}

/// Flow-controlled receiver for an inbound raw-binary stream from `pt-ssh-helper`.
///
/// Automatically sends `WindowUpdate` frames as chunks are consumed so the helper
/// never overruns memory or starves other streams.
pub struct InboundStream {
    stream_id: u64,
    rx: mpsc::Receiver<InboundStreamItem>,
    abort_rx: Option<oneshot::Receiver<HelperClientError>>,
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
        loop {
            let item = match self.abort_rx.as_mut() {
                Some(abort_rx) => {
                    tokio::select! {
                        biased;
                        res = abort_rx => {
                            self.abort_rx = None;
                            if let Ok(err) = res {
                                self.finished = true;
                                self.rx.close();
                                while self.rx.try_recv().is_ok() {}
                                self.client.unregister_inbound_stream(self.stream_id);
                                return Err(err);
                            }
                            continue;
                        }
                        item = self.rx.recv() => item,
                    }
                }
                None => self.rx.recv().await,
            };

            match item {
                Some(InboundStreamItem::Data(bytes)) => {
                    let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
                    self.consumed_since_credit = self.consumed_since_credit.saturating_add(len);
                    if self.consumed_since_credit >= STREAM_WINDOW_LOW_WATER {
                        let credit = self.consumed_since_credit;
                        self.consumed_since_credit = 0;
                        self.client
                            .lifecycle
                            .inner
                            .writer
                            .queue_window_update(self.stream_id, credit)?;
                    }
                    return Ok(Some(bytes));
                }
                Some(InboundStreamItem::End) => {
                    self.finished = true;
                    self.client.unregister_inbound_stream(self.stream_id);
                    return Ok(None);
                }
                Some(InboundStreamItem::Error(err)) => {
                    self.finished = true;
                    self.client.unregister_inbound_stream(self.stream_id);
                    return Err(err);
                }
                None => {
                    self.finished = true;
                    self.client.unregister_inbound_stream(self.stream_id);
                    return Err(HelperClientError::Disconnected);
                }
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
                .queue_cancel_stream(self.stream_id);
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
        let ready_fut = read_ready_marker(&mut buf_reader, config.max_banner_bytes);
        let ready_res = match config.connect_timeout {
            Some(timeout) => tokio::time::timeout(timeout, ready_fut)
                .await
                .map_err(|_| HelperClientError::Timeout {
                    operation: "ready_marker",
                    timeout,
                })?,
            None => ready_fut.await,
        };
        ready_res.map_err(|err| match err {
            ProtocolError::ProtocolMismatch { expected, actual } => {
                HelperClientError::ProtocolMismatch { expected, actual }
            }
            other => HelperClientError::Protocol(other),
        })?;

        let (frame_writer, writer_handle) = FrameWriter::spawn(writer, config.max_frame_bytes);
        let (events_tx, _) = broadcast::channel(EVENT_BROADCAST_CAPACITY);
        let (errors_tx, _) = broadcast::channel(ERROR_BROADCAST_CAPACITY);
        let (closed_tx, _) = watch::channel(false);

        let inner = Arc::new(ClientInner {
            writer: frame_writer,
            pending: Mutex::new(HashMap::new()),
            inbound_streams: Mutex::new(HashMap::new()),
            events_tx,
            errors_tx,
            closed_tx,
            last_error: Mutex::new(None),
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

    /// Subscribe to transport closure notifications (`true` once the connection closes).
    pub fn subscribe_closed(&self) -> watch::Receiver<bool> {
        self.inner().closed_tx.subscribe()
    }

    /// Subscribe to observable connection-level protocol/decode errors.
    pub fn subscribe_errors(&self) -> broadcast::Receiver<HelperConnectionError> {
        self.inner().errors_tx.subscribe()
    }

    /// Returns the most recent connection-level protocol or decode error, if any.
    pub fn last_error(&self) -> Option<HelperConnectionError> {
        self.inner()
            .last_error
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Allocate a unique client-side stream ID.
    pub fn allocate_stream_id(&self) -> u64 {
        self.inner().next_stream_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Start an in-flight control request and return a handle supporting explicit cancellation.
    ///
    /// Writer queue capacity is reserved before inserting into `pending`, so cancelling or
    /// timing out while awaiting queue space never leaks a pending request entry.
    pub async fn start_request(
        &self,
        req: ControlRequest,
    ) -> Result<InFlightRequest, HelperClientError> {
        if self.is_closed() {
            return Err(HelperClientError::Disconnected);
        }

        let id = self.inner().next_request_id.fetch_add(1, Ordering::Relaxed);
        let associated_stream_id = req.associated_stream_id();
        let frame = Frame::json(FrameKind::ControlRequest, id, &req)?;
        let max_frame_bytes = self.inner().writer.max_frame_bytes();
        if frame.payload.len() > max_frame_bytes {
            return Err(WriteQueueError::Protocol(ProtocolError::FrameTooLarge {
                length: u32::try_from(frame.payload.len()).unwrap_or(u32::MAX),
                max_bytes: max_frame_bytes,
            })
            .into());
        }
        {
            let pending = self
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
        }

        let permit = self.inner().writer.reserve_high().await?;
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
            pending.insert(
                id,
                PendingRequest {
                    tx,
                    associated_stream_id,
                },
            );
        }
        permit.send(frame);

        Ok(InFlightRequest {
            id,
            associated_stream_id,
            rx,
            client: self.clone(),
        })
    }

    /// Start an in-flight control request with a timeout covering writer-queue enqueue.
    ///
    /// Unlike [`Self::request_with_timeout`], this does not close the transport on timeout.
    pub async fn start_request_with_timeout(
        &self,
        req: ControlRequest,
        timeout: Duration,
    ) -> Result<InFlightRequest, HelperClientError> {
        match tokio::time::timeout(timeout, self.start_request(req)).await {
            Ok(res) => res,
            Err(_) => Err(HelperClientError::Timeout {
                operation: "control_request",
                timeout,
            }),
        }
    }

    /// Send a control RPC request and await its response using the configured RPC timeout.
    ///
    /// If the request times out, the underlying client transport is closed immediately so a
    /// wedged helper connection cannot be reused.
    pub async fn request(
        &self,
        req: ControlRequest,
    ) -> Result<ControlResponse, HelperClientError> {
        self.request_with_timeout(req, self.inner().config.request_timeout)
            .await
    }

    /// Send a control RPC request with an explicit timeout override.
    ///
    /// On timeout, the underlying client transport is closed immediately so a wedged
    /// connection is invalidated and evicted on the next caller lookup.
    pub async fn request_with_timeout(
        &self,
        req: ControlRequest,
        timeout: Option<Duration>,
    ) -> Result<ControlResponse, HelperClientError> {
        match timeout {
            Some(dur) => {
                match tokio::time::timeout(dur, async {
                    self.start_request(req).await?.wait().await
                })
                .await
                {
                    Ok(res) => res,
                    Err(_) => {
                        self.close();
                        Err(HelperClientError::Timeout {
                            operation: "control_request",
                            timeout: dur,
                        })
                    }
                }
            }
            None => self.start_request(req).await?.wait().await,
        }
    }

    /// Cancel an in-flight control request by request ID, waking any locally associated
    /// outbound producer and terminating any locally associated inbound receiver.
    pub async fn cancel_request(&self, request_id: u64) -> Result<(), HelperClientError> {
        let stream_id = self.inner().cancel_local_request_stream(request_id);
        self.inner()
            .writer
            .send_high(Frame::cancel_request(request_id))
            .await?;
        if let Some(stream_id) = stream_id {
            self.inner().writer.queue_cancel_stream(stream_id)?;
        }
        Ok(())
    }

    /// Cancel an active bulk stream by stream ID without affecting control requests.
    pub async fn cancel_stream(&self, stream_id: u64) -> Result<(), HelperClientError> {
        self.inner().cancel_local_stream(stream_id);
        self.inner().writer.queue_cancel_stream(stream_id)?;
        Ok(())
    }

    /// Register an inbound flow-controlled stream receiver BEFORE sending the RPC that
    /// starts the remote stream (avoiding any race with early `StreamData` frames).
    pub fn register_inbound_stream(&self, stream_id: u64) -> InboundStream {
        let (tx, rx) = mpsc::channel(INBOUND_STREAM_QUEUE_CAPACITY);
        let (abort_tx, abort_rx) = oneshot::channel();
        let (cancel_tx, _) = watch::channel(false);
        self.inner()
            .inbound_streams
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(
                stream_id,
                InboundStreamEntry {
                    tx,
                    abort_tx: Some(abort_tx),
                    cancel_tx,
                },
            );
        InboundStream {
            stream_id,
            rx,
            abort_rx: Some(abort_rx),
            client: self.clone(),
            consumed_since_credit: 0,
            finished: false,
        }
    }

    fn unregister_inbound_stream(&self, stream_id: u64) {
        if let Some(entry) = self
            .inner()
            .inbound_streams
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&stream_id)
        {
            entry.signal_cancel();
        }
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
    let mut terminal_error: Option<HelperConnectionError> = None;

    loop {
        let frame = match read_frame(&mut reader, inner.config.max_frame_bytes).await {
            Ok(Some(frame)) => frame,
            Ok(None) => break,
            Err(err) => {
                let conn_err = HelperConnectionError::FrameRead {
                    detail: err.to_string(),
                };
                inner.record_error(conn_err.clone());
                terminal_error = Some(conn_err);
                break;
            }
        };

        match frame.kind {
            FrameKind::ControlResponse => {
                let pending = inner
                    .pending
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&frame.id);
                match serde_json::from_slice::<ControlResponse>(&frame.payload) {
                    Ok(resp) => {
                        if let Some(req) = pending {
                            let _ = req.tx.send(Ok(resp));
                        }
                    }
                    Err(err) => {
                        let detail = err.to_string();
                        inner.record_error(HelperConnectionError::ProtocolDecode {
                            kind: FrameKind::ControlResponse,
                            id: frame.id,
                            detail: detail.clone(),
                        });
                        if let Some(req) = pending {
                            let _ = req.tx.send(Err(HelperClientError::ProtocolDecode {
                                kind: FrameKind::ControlResponse,
                                id: frame.id,
                                detail,
                            }));
                        }
                    }
                }
            }
            FrameKind::ControlError => {
                let pending = inner
                    .pending
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&frame.id);
                match serde_json::from_slice::<HelperWireError>(&frame.payload) {
                    Ok(wire_err) => {
                        if let Some(req) = pending {
                            let _ = req.tx.send(Err(HelperClientError::Remote(wire_err)));
                        }
                    }
                    Err(err) => {
                        let detail = err.to_string();
                        inner.record_error(HelperConnectionError::ProtocolDecode {
                            kind: FrameKind::ControlError,
                            id: frame.id,
                            detail: detail.clone(),
                        });
                        if let Some(req) = pending {
                            let _ = req.tx.send(Err(HelperClientError::ProtocolDecode {
                                kind: FrameKind::ControlError,
                                id: frame.id,
                                detail,
                            }));
                        }
                    }
                }
            }
            FrameKind::StreamData => {
                deliver_inbound_stream_item(
                    &inner,
                    frame.id,
                    InboundStreamItem::Data(frame.payload),
                    false,
                )
                .await;
            }
            FrameKind::StreamEnd => {
                deliver_inbound_stream_item(&inner, frame.id, InboundStreamItem::End, true).await;
            }
            FrameKind::StreamError => {
                let err = match serde_json::from_slice::<HelperWireError>(&frame.payload) {
                    Ok(wire_err) => HelperClientError::Remote(wire_err),
                    Err(e) => {
                        let detail = e.to_string();
                        inner.record_error(HelperConnectionError::ProtocolDecode {
                            kind: FrameKind::StreamError,
                            id: frame.id,
                            detail: detail.clone(),
                        });
                        HelperClientError::ProtocolDecode {
                            kind: FrameKind::StreamError,
                            id: frame.id,
                            detail,
                        }
                    }
                };
                deliver_inbound_stream_item(
                    &inner,
                    frame.id,
                    InboundStreamItem::Error(err),
                    true,
                )
                .await;
            }
            FrameKind::WindowUpdate => match frame.parse_window_update() {
                Ok(delta) => inner.writer.credit_stream_window(frame.id, delta),
                Err(err) => {
                    inner.record_error(HelperConnectionError::ProtocolDecode {
                        kind: FrameKind::WindowUpdate,
                        id: frame.id,
                        detail: err.to_string(),
                    });
                }
            },
            FrameKind::Event => match serde_json::from_slice::<HelperEvent>(&frame.payload) {
                Ok(event) => {
                    let _ = inner.events_tx.send(event);
                }
                Err(err) => {
                    inner.record_error(HelperConnectionError::ProtocolDecode {
                        kind: FrameKind::Event,
                        id: frame.id,
                        detail: err.to_string(),
                    });
                }
            },
            FrameKind::CancelStream => {
                inner.cancel_local_stream(frame.id);
            }
            FrameKind::ControlRequest | FrameKind::CancelRequest => {
                inner.record_error(HelperConnectionError::UnexpectedFrame {
                    kind: frame.kind,
                    id: frame.id,
                });
            }
        }
    }

    inner.fail_all_pending_with(terminal_error);
}

async fn deliver_inbound_stream_item(
    inner: &ClientInner,
    stream_id: u64,
    item: InboundStreamItem,
    remove_after: bool,
) {
    let target = {
        let guard = inner
            .inbound_streams
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .get(&stream_id)
            .map(|entry| (entry.tx.clone(), entry.cancel_tx.subscribe()))
    };
    let Some((tx, mut cancel_rx)) = target else {
        return;
    };
    let send_failed = tokio::select! {
        biased;
        _ = cancel_rx.wait_for(|&cancelled| cancelled) => true,
        res = tx.send(item) => res.is_err(),
    };
    if remove_after || send_failed {
        inner
            .inbound_streams
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&stream_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{write_frame, write_ready_marker};
    use std::time::Duration;
    use tokio::io::AsyncWriteExt;

    #[tokio::test]
    async fn unknown_fields_and_malformed_events_surface_as_inspectable_errors() {
        let (client_read, mut server_write) = tokio::io::duplex(4096);
        let (mut server_read, client_write) = tokio::io::duplex(4096);

        write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
            .await
            .expect("write ready marker");

        let client = HelperClient::connect(client_read, client_write)
            .await
            .expect("connect client");
        let mut errors_rx = client.subscribe_errors();

        // 1. Unknown field on ControlResponse must fail the pending request with ProtocolDecode
        //    and be observable on both subscribe_errors() and last_error().
        let ping_req = client
            .start_request(ControlRequest::Ping { nonce: 7 })
            .await
            .expect("start ping");
        let req_frame = read_frame(&mut server_read, MAX_FRAME_BYTES)
            .await
            .expect("read req")
            .expect("req present");
        let bad_resp_frame = Frame::new(
            FrameKind::ControlResponse,
            req_frame.id,
            br#"{"op":"pong","nonce":7,"unexpected_field":true}"#.to_vec(),
        );
        write_frame(&mut server_write, &bad_resp_frame, MAX_FRAME_BYTES)
            .await
            .expect("write bad resp");
        server_write.flush().await.expect("flush");

        let res = ping_req.wait().await;
        match res {
            Err(HelperClientError::ProtocolDecode { kind, id, detail }) => {
                assert_eq!(kind, FrameKind::ControlResponse);
                assert_eq!(id, req_frame.id);
                assert!(detail.contains("unknown field"), "unexpected detail: {detail}");
            }
            other => panic!("expected ProtocolDecode error, got: {other:?}"),
        }

        let err_event = tokio::time::timeout(Duration::from_secs(2), errors_rx.recv())
            .await
            .expect("error broadcast timeout")
            .expect("error broadcast");
        assert!(matches!(
            err_event,
            HelperConnectionError::ProtocolDecode {
                kind: FrameKind::ControlResponse,
                id,
                ref detail,
            } if id == req_frame.id && detail.contains("unknown field")
        ));
        assert_eq!(client.last_error(), Some(err_event));

        // 2. Unknown event variant and unknown field on a known event must both surface as
        //    inspectable ProtocolDecode errors (never silently dropped).
        let unknown_event = Frame::new(
            FrameKind::Event,
            0,
            br#"{"event":"future_unknown_event","foo":1}"#.to_vec(),
        );
        write_frame(&mut server_write, &unknown_event, MAX_FRAME_BYTES)
            .await
            .expect("write unknown event");
        let bad_field_event = Frame::new(
            FrameKind::Event,
            0,
            br#"{"event":"pty_exit","terminal_id":"t-1","extra":99}"#.to_vec(),
        );
        write_frame(&mut server_write, &bad_field_event, MAX_FRAME_BYTES)
            .await
            .expect("write bad field event");
        server_write.flush().await.expect("flush");

        let ev1 = tokio::time::timeout(Duration::from_secs(2), errors_rx.recv())
            .await
            .expect("ev1 timeout")
            .expect("ev1");
        assert!(matches!(
            ev1,
            HelperConnectionError::ProtocolDecode {
                kind: FrameKind::Event,
                id: 0,
                ref detail,
            } if detail.contains("unknown variant")
        ));

        let ev2 = tokio::time::timeout(Duration::from_secs(2), errors_rx.recv())
            .await
            .expect("ev2 timeout")
            .expect("ev2");
        assert!(matches!(
            ev2,
            HelperConnectionError::ProtocolDecode {
                kind: FrameKind::Event,
                id: 0,
                ref detail,
            } if detail.contains("unknown field")
        ));
        assert_eq!(client.last_error(), Some(ev2));
    }

    #[tokio::test]
    async fn frame_read_error_propagates_to_pending_requests_with_detail() {
        let (client_read, mut server_write) = tokio::io::duplex(4096);
        let (mut server_read, client_write) = tokio::io::duplex(4096);

        write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
            .await
            .expect("write ready marker");

        let client = HelperClient::connect(client_read, client_write)
            .await
            .expect("connect client");

        let pending_req = client
            .start_request(ControlRequest::Ping { nonce: 99 })
            .await
            .expect("start ping");
        let _ = read_frame(&mut server_read, MAX_FRAME_BYTES)
            .await
            .expect("read req");

        // Write a header with unknown frame kind 250.
        let mut bad_header = [0u8; crate::protocol::FRAME_HEADER_LEN];
        bad_header[0..4].copy_from_slice(&0u32.to_be_bytes());
        bad_header[4] = 250u8;
        bad_header[5..13].copy_from_slice(&1u64.to_be_bytes());
        server_write.write_all(&bad_header).await.expect("write bad header");
        server_write.flush().await.expect("flush");

        let res = pending_req.wait().await;
        match res {
            Err(HelperClientError::ConnectionError(HelperConnectionError::FrameRead { detail })) => {
                assert!(
                    detail.contains("250"),
                    "expected unknown frame kind 250 in detail, got: {detail}"
                );
            }
            other => panic!("expected ConnectionError(FrameRead), got: {other:?}"),
        }
        assert!(matches!(
            client.last_error(),
            Some(HelperConnectionError::FrameRead { ref detail }) if detail.contains("250")
        ));
    }

    #[tokio::test]
    async fn cancel_request_wakes_full_window_upload_producer() {
        let (client_read, mut server_write) = tokio::io::duplex(4096);
        let (mut server_read, client_write) = tokio::io::duplex(64 * 1024);

        write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
            .await
            .expect("write ready marker");

        let client = HelperClient::connect(client_read, client_write)
            .await
            .expect("connect client");

        let stream_id = client.allocate_stream_id();
        let upload_req = client
            .start_request(ControlRequest::BulkUploadStart {
                stream_id,
                expected_bytes: Some(32 * 1024),
            })
            .await
            .expect("start upload");

        // Open outbound stream with a tiny 1 KiB window and 1 KiB chunks; the server
        // never grants additional credit, so sending 16 KiB fills window + local queue.
        let mut outbound = client
            .open_outbound_stream(stream_id, 1024, 1024)
            .expect("open outbound stream");

        let producer = tokio::spawn(async move {
            let payload = vec![0xCCu8; 16 * 1024];
            outbound.send_bytes(&payload).await
        });

        // Wait until the ControlRequest and initial window-worth of StreamData have been written
        // and the producer is blocked on the full outbound queue.
        let req_frame = read_frame(&mut server_read, MAX_FRAME_BYTES)
            .await
            .expect("read req")
            .expect("req frame");
        assert_eq!(req_frame.kind, FrameKind::ControlRequest);
        assert_eq!(req_frame.id, upload_req.id());

        let data_frame = read_frame(&mut server_read, MAX_FRAME_BYTES)
            .await
            .expect("read first chunk")
            .expect("data frame");
        assert_eq!(data_frame.kind, FrameKind::StreamData);
        assert_eq!(data_frame.id, stream_id);
        assert_eq!(data_frame.payload.len(), 1024);

        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(!producer.is_finished(), "producer should be blocked on full window/queue");

        // Cancel via public HelperClient::cancel_request(id), NOT InFlightRequest::cancel().
        client
            .cancel_request(upload_req.id())
            .await
            .expect("cancel_request");

        let prod_res = tokio::time::timeout(Duration::from_secs(2), producer)
            .await
            .expect("producer must wake promptly on cancel_request")
            .expect("producer join");
        assert!(
            matches!(prod_res, Err(WriteQueueError::StreamCancelled(id)) if id == stream_id),
            "expected StreamCancelled({stream_id}), got: {prod_res:?}"
        );

        let cancel_frame = tokio::time::timeout(
            Duration::from_secs(2),
            read_frame(&mut server_read, MAX_FRAME_BYTES),
        )
        .await
        .expect("read cancel frame timeout")
        .expect("read cancel frame")
        .expect("cancel frame present");
        assert_eq!(cancel_frame.kind, FrameKind::CancelRequest);
        assert_eq!(cancel_frame.id, upload_req.id());
    }

    #[tokio::test]
    async fn cancel_stream_terminates_active_download_even_when_queue_is_full() {
        let (client_read, mut server_write) = tokio::io::duplex(64 * 1024);
        let (mut server_read, client_write) = tokio::io::duplex(4096);

        write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
            .await
            .expect("write ready marker");

        let client = HelperClient::connect(client_read, client_write)
            .await
            .expect("connect client");

        let stream_id = client.allocate_stream_id();
        let mut inbound = client.register_inbound_stream(stream_id);

        // Fill the inbound stream's bounded data queue completely with no terminal frame.
        for i in 0..INBOUND_STREAM_QUEUE_CAPACITY {
            let chunk = Frame::new(FrameKind::StreamData, stream_id, vec![i as u8; 64]);
            write_frame(&mut server_write, &chunk, MAX_FRAME_BYTES)
                .await
                .expect("write stream chunk");
        }
        server_write.flush().await.expect("flush chunks");

        // Give the reader loop a moment to fill the mpsc channel.
        tokio::time::sleep(Duration::from_millis(30)).await;

        // Cancel via public HelperClient::cancel_stream(stream_id).
        client
            .cancel_stream(stream_id)
            .await
            .expect("cancel_stream");

        // Even though the data queue was completely full and the server sent no terminal frame,
        // next_chunk() must immediately terminate with Cancelled.
        let chunk_res = tokio::time::timeout(Duration::from_secs(2), inbound.next_chunk())
            .await
            .expect("next_chunk must not hang after cancel_stream");
        assert!(
            matches!(chunk_res, Err(HelperClientError::Cancelled)),
            "expected Cancelled, got: {chunk_res:?}"
        );

        let cancel_frame = tokio::time::timeout(
            Duration::from_secs(2),
            read_frame(&mut server_read, MAX_FRAME_BYTES),
        )
        .await
        .expect("read CancelStream timeout")
        .expect("read CancelStream")
        .expect("CancelStream frame present");
        assert_eq!(cancel_frame.kind, FrameKind::CancelStream);
        assert_eq!(cancel_frame.id, stream_id);
    }

    #[tokio::test]
    async fn cancel_stream_unblocks_reader_loop_without_polling_or_dropping_receiver() {
        let (client_read, mut server_write) = tokio::io::duplex(64 * 1024);
        let (mut server_read, client_write) = tokio::io::duplex(4096);

        write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
            .await
            .expect("write ready marker");

        let client = HelperClient::connect(client_read, client_write)
            .await
            .expect("connect client");

        let stream_id = client.allocate_stream_id();
        // Keep the receiver handle alive without polling next_chunk() or dropping it.
        let mut inbound = client.register_inbound_stream(stream_id);

        // Start an unrelated RPC request so we can verify its response is not starved.
        let ping_req = client
            .start_request(ControlRequest::Ping { nonce: 12345 })
            .await
            .expect("start ping");
        let ping_frame = read_frame(&mut server_read, MAX_FRAME_BYTES)
            .await
            .expect("read ping")
            .expect("ping frame present");
        assert_eq!(ping_frame.kind, FrameKind::ControlRequest);
        assert_eq!(ping_frame.id, ping_req.id());

        // Write INBOUND_STREAM_QUEUE_CAPACITY + 1 chunks so the reader loop fills the channel
        // and blocks awaiting send() on the extra chunk, followed by the unrelated Pong response.
        for i in 0..=INBOUND_STREAM_QUEUE_CAPACITY {
            let chunk = Frame::new(FrameKind::StreamData, stream_id, vec![i as u8; 64]);
            write_frame(&mut server_write, &chunk, MAX_FRAME_BYTES)
                .await
                .expect("write stream chunk");
        }
        let pong_frame = Frame::json(
            FrameKind::ControlResponse,
            ping_req.id(),
            &ControlResponse::Pong { nonce: 12345 },
        )
        .expect("encode pong");
        write_frame(&mut server_write, &pong_frame, MAX_FRAME_BYTES)
            .await
            .expect("write pong");
        server_write.flush().await.expect("flush");

        // Allow the reader loop to fill the inbound queue and block on the extra chunk.
        tokio::time::sleep(Duration::from_millis(30)).await;

        // Cancel the stream WITHOUT polling or dropping `inbound`.
        client
            .cancel_stream(stream_id)
            .await
            .expect("cancel_stream");

        // The unrelated Ping response must complete promptly once the reader loop unblocks.
        let ping_resp = tokio::time::timeout(Duration::from_secs(2), ping_req.wait())
            .await
            .expect("unrelated ping response must not be starved after stream cancellation")
            .expect("ping response ok");
        assert!(matches!(ping_resp, ControlResponse::Pong { nonce: 12345 }));

        // Receiver is still alive and reports Cancelled when eventually polled.
        let chunk_res = tokio::time::timeout(Duration::from_secs(2), inbound.next_chunk())
            .await
            .expect("next_chunk timeout");
        assert!(
            matches!(chunk_res, Err(HelperClientError::Cancelled)),
            "expected Cancelled, got: {chunk_res:?}"
        );
    }

    #[tokio::test]
    async fn stalled_full_writer_queue_times_out_promptly_with_zero_leaked_pending_requests() {
        let (client_read, mut server_write) = tokio::io::duplex(4096);
        // Tiny outbound pipe that is never drained so the writer task stalls on write_all.
        let (_server_read, client_write) = tokio::io::duplex(64);

        write_ready_marker(&mut server_write, HELPER_PROTOCOL_VERSION)
            .await
            .expect("write ready marker");

        let client = HelperClient::connect(client_read, client_write)
            .await
            .expect("connect client");

        // Fill the pipe and the bounded high-priority queue until try_send_high rejects.
        let payload = vec![b'x'; 256];
        let mut enqueued = 0usize;
        loop {
            let frame = Frame::new(FrameKind::ControlRequest, 0, payload.clone());
            if client.inner().writer.try_send_high(frame).is_err() {
                break;
            }
            enqueued += 1;
            if enqueued == 1 {
                // Give the writer task a moment to pick up the first frame and stall on the full pipe.
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert!(enqueued < 4096, "writer queue should be bounded");
        }
        assert_eq!(client.inner().pending.lock().unwrap().len(), 0);

        // 1. start_request_with_timeout must time out promptly without closing the client or leaking pending.
        let err = match tokio::time::timeout(
            Duration::from_secs(2),
            client.start_request_with_timeout(
                ControlRequest::Ping { nonce: 1 },
                Duration::from_millis(40),
            ),
        )
        .await
        .expect("start_request_with_timeout must not hang on full writer queue")
        {
            Err(err) => err,
            Ok(_) => panic!("expected timeout"),
        };
        assert!(
            matches!(err, HelperClientError::Timeout { .. }),
            "expected Timeout, got {err:?}"
        );
        assert!(
            !client.is_closed(),
            "start_request_with_timeout must not close the transport"
        );
        assert_eq!(
            client.inner().pending.lock().unwrap().len(),
            0,
            "enqueue timeout must leave zero leaked pending requests"
        );

        // 2. request_with_timeout must also time out promptly, close the transport, and leave zero leaked pending.
        let err = tokio::time::timeout(
            Duration::from_secs(2),
            client.request_with_timeout(
                ControlRequest::Ping { nonce: 2 },
                Some(Duration::from_millis(40)),
            ),
        )
        .await
        .expect("request_with_timeout must not hang on full writer queue")
        .expect_err("expected timeout");
        assert!(
            matches!(err, HelperClientError::Timeout { .. }),
            "expected Timeout, got {err:?}"
        );
        assert!(client.is_closed());
        assert_eq!(
            client.inner().pending.lock().unwrap().len(),
            0,
            "request_with_timeout must leave zero leaked pending requests"
        );
    }
}

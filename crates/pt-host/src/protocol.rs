//! Binary wire protocol, framing, handshake, and fair-scheduled flow control
//! between Polytome and `pt-ssh-helper`.
//!
//! ## Opening Handshake
//! Before binary framing begins, `pt-ssh-helper` writes a single ASCII line to stdout:
//! `PT-SSH-HELPER-READY v<HELPER_PROTOCOL_VERSION>\n`
//! and flushes immediately. The client scans stdout up to [`MAX_BANNER_BYTES`] for this
//! marker (tolerating bounded SSH login-banner noise) before sending any binary frames so
//! read-ahead login shells cannot swallow early protocol frames.
//!
//! ## Binary Framing (big-endian / network byte order)
//! Every frame after the ready marker has a 13-byte fixed header followed by `length` payload bytes:
//! - `length: u32` — payload byte length (capped at [`MAX_FRAME_BYTES`])
//! - `kind: u8` — [`FrameKind`] discriminant
//! - `id: u64` — request or stream ID (`0` for connection-scoped frames)
//! - `payload: [u8; length]`

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use pt_bridge::{
    AppendPromptHistoryResponse, ArtifactEntry, ConfigWatcherStatus, EvidenceEntry, FsCatalogResponse,
    FsEntry, FsListResponse, FsReadImageResponse, FsReadResponse, FsWatchEvent, FsWatchResponse,
    FsWriteResponse, PromptHistoryResponse, ResolveTranscriptPathsResponse,
    SearchSessionFilesResponse, TerminalAttachResponse, TerminalInfo,
};
use pt_fleet::HostFsError;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, Notify};
use tokio::task::JoinHandle;

use crate::pty::PtyError;
use crate::watcher::WatcherError;

/// Wire protocol version checked during the opening handshake (not the app version).
/// Bumped only on wire or required-behavior changes.
pub const HELPER_PROTOCOL_VERSION: u32 = 2;

/// ASCII prefix emitted on stdout by `pt-ssh-helper` before binary framing begins.
pub const HELPER_READY_MARKER_PREFIX: &str = "PT-SSH-HELPER-READY v";

/// Fixed binary frame header length: `u32` length + `u8` kind + `u64` id.
pub const FRAME_HEADER_LEN: usize = 13;

/// Target chunk size for bulk binary transfers (64 KiB).
pub const BULK_CHUNK_BYTES: usize = 64 * 1024;

/// Hard cap on a single binary frame payload (16 MiB).
/// Accommodates max text reads/writes (2 MiB), base64 image reads (10 MiB raw → ~13.3 MiB),
/// and 20k-entry file catalogs while still rejecting oversized/corrupted frames before allocation.
pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

/// Maximum concurrent in-flight control requests per helper connection.
pub const MAX_IN_FLIGHT_REQUESTS: usize = 256;

/// Maximum login-banner noise tolerated before the helper's opening ready marker (64 KiB).
pub const MAX_BANNER_BYTES: usize = 64 * 1024;

/// Default per-stream flow-control credit window (256 KiB = 4 × 64 KiB chunks).
pub const DEFAULT_STREAM_WINDOW_BYTES: u32 = 256 * 1024;

/// Consumed-byte threshold after which a receiver emits a `WindowUpdate` frame.
pub const STREAM_WINDOW_LOW_WATER: u32 = 128 * 1024;

/// Maximum queued chunks buffered locally per outbound stream before backpressuring the producer.
const MAX_QUEUED_CHUNKS_PER_STREAM: usize = 8;

/// High-priority outbound control queue capacity.
const HIGH_PRIORITY_QUEUE_CAPACITY: usize = 512;

/// Binary frame kind discriminants.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum FrameKind {
    /// JSON-encoded [`ControlRequest`] (client → helper, keyed by `request_id`).
    ControlRequest = 1,
    /// JSON-encoded [`ControlResponse`] (helper → client, keyed by `request_id`).
    ControlResponse = 2,
    /// JSON-encoded [`HelperWireError`] (helper → client, keyed by `request_id`).
    ControlError = 3,
    /// Cancel an in-flight `request_id` (client → helper).
    CancelRequest = 4,
    /// Raw binary bytes for `stream_id` (bidirectional).
    StreamData = 5,
    /// Clean end-of-stream for `stream_id` (bidirectional; empty or optional JSON trailer).
    StreamEnd = 6,
    /// Abnormal termination of `stream_id` with JSON-encoded [`HelperWireError`] (bidirectional).
    StreamError = 7,
    /// Per-stream flow-control credit increment: 4-byte big-endian `u32` (bidirectional).
    WindowUpdate = 8,
    /// JSON-encoded [`HelperEvent`] pushed from helper → client.
    Event = 9,
    /// Cancel an active `stream_id` (bidirectional).
    CancelStream = 10,
}

impl TryFrom<u8> for FrameKind {
    type Error = ProtocolError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            1 => Ok(Self::ControlRequest),
            2 => Ok(Self::ControlResponse),
            3 => Ok(Self::ControlError),
            4 => Ok(Self::CancelRequest),
            5 => Ok(Self::StreamData),
            6 => Ok(Self::StreamEnd),
            7 => Ok(Self::StreamError),
            8 => Ok(Self::WindowUpdate),
            9 => Ok(Self::Event),
            10 => Ok(Self::CancelStream),
            other => Err(ProtocolError::UnknownFrameKind(other)),
        }
    }
}

/// Low-level protocol framing and handshake errors.
#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("helper protocol version mismatch: expected v{expected}, got v{actual}")]
    ProtocolMismatch { expected: u32, actual: u32 },
    #[error("helper ready marker not seen within {max_bytes} bytes of stdout banner")]
    BannerTooLarge { max_bytes: usize },
    #[error("helper closed stdout before emitting ready marker (banner: {banner_preview:?})")]
    UnexpectedEofBeforeReady { banner_preview: String },
    #[error("malformed helper ready marker: {0:?}")]
    MalformedReadyMarker(String),
    #[error("frame payload length {length} exceeds maximum allowed {max_bytes} bytes")]
    FrameTooLarge { length: u32, max_bytes: usize },
    #[error("unknown frame kind: {0}")]
    UnknownFrameKind(u8),
    #[error("invalid WindowUpdate payload length: expected 4 bytes, got {0}")]
    InvalidWindowUpdate(usize),
    #[error("unexpected EOF while reading binary frame")]
    UnexpectedEof,
    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

/// A single decoded binary frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub kind: FrameKind,
    pub id: u64,
    pub payload: Vec<u8>,
}

impl Frame {
    pub fn new(kind: FrameKind, id: u64, payload: Vec<u8>) -> Self {
        Self { kind, id, payload }
    }

    pub fn json<T: Serialize>(kind: FrameKind, id: u64, value: &T) -> Result<Self, ProtocolError> {
        let payload = serde_json::to_vec(value)?;
        Ok(Self { kind, id, payload })
    }

    pub fn window_update(stream_id: u64, delta: u32) -> Self {
        Self {
            kind: FrameKind::WindowUpdate,
            id: stream_id,
            payload: delta.to_be_bytes().to_vec(),
        }
    }

    pub fn parse_window_update(&self) -> Result<u32, ProtocolError> {
        if self.payload.len() != 4 {
            return Err(ProtocolError::InvalidWindowUpdate(self.payload.len()));
        }
        Ok(u32::from_be_bytes([
            self.payload[0],
            self.payload[1],
            self.payload[2],
            self.payload[3],
        ]))
    }

    pub fn cancel_request(request_id: u64) -> Self {
        Self {
            kind: FrameKind::CancelRequest,
            id: request_id,
            payload: Vec::new(),
        }
    }

    pub fn cancel_stream(stream_id: u64) -> Self {
        Self {
            kind: FrameKind::CancelStream,
            id: stream_id,
            payload: Vec::new(),
        }
    }
}

/// Format the helper's opening ready marker line.
pub fn format_ready_marker(version: u32) -> String {
    format!("{HELPER_READY_MARKER_PREFIX}{version}\n")
}

/// Write and flush the helper's opening ready marker line.
pub async fn write_ready_marker<W: AsyncWrite + Unpin>(
    writer: &mut W,
    version: u32,
) -> Result<(), ProtocolError> {
    let line = format_ready_marker(version);
    writer.write_all(line.as_bytes()).await?;
    writer.flush().await?;
    Ok(())
}

/// Read stdout up to `max_banner_bytes` until the helper's opening ready marker line is seen,
/// validating that the protocol version matches [`HELPER_PROTOCOL_VERSION`].
///
/// Any bytes buffered after the marker's trailing `\n` remain intact in `reader` for subsequent
/// binary [`read_frame`] calls.
pub async fn read_ready_marker<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    max_banner_bytes: usize,
) -> Result<u32, ProtocolError> {
    let mut total_read = 0usize;
    let mut banner_preview = Vec::new();
    let mut line_buf = Vec::new();

    loop {
        line_buf.clear();
        let n = read_line_bounded(reader, &mut line_buf, max_banner_bytes - total_read).await?;
        if n == 0 {
            let preview = String::from_utf8_lossy(&banner_preview).into_owned();
            return Err(ProtocolError::UnexpectedEofBeforeReady {
                banner_preview: preview,
            });
        }
        total_read += n;

        // Check whether this line ends with '\n'. If not, we hit the remaining budget mid-line.
        let ends_with_newline = line_buf.ends_with(b"\n");
        let trimmed = strip_crlf(&line_buf);
        if let Ok(line_str) = std::str::from_utf8(trimmed) {
            if let Some(version_str) = line_str.strip_prefix(HELPER_READY_MARKER_PREFIX) {
                if !ends_with_newline {
                    return Err(ProtocolError::BannerTooLarge {
                        max_bytes: max_banner_bytes,
                    });
                }
                let actual: u32 = version_str
                    .trim()
                    .parse()
                    .map_err(|_| ProtocolError::MalformedReadyMarker(line_str.to_string()))?;
                if actual != HELPER_PROTOCOL_VERSION {
                    return Err(ProtocolError::ProtocolMismatch {
                        expected: HELPER_PROTOCOL_VERSION,
                        actual,
                    });
                }
                return Ok(actual);
            }
        }

        if banner_preview.len() < 512 {
            let take = (512 - banner_preview.len()).min(line_buf.len());
            banner_preview.extend_from_slice(&line_buf[..take]);
        }

        if total_read >= max_banner_bytes {
            return Err(ProtocolError::BannerTooLarge {
                max_bytes: max_banner_bytes,
            });
        }
    }
}

fn strip_crlf(bytes: &[u8]) -> &[u8] {
    let bytes = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    bytes.strip_suffix(b"\r").unwrap_or(bytes)
}

async fn read_line_bounded<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    out: &mut Vec<u8>,
    max_bytes: usize,
) -> Result<usize, std::io::Error> {
    if max_bytes == 0 {
        return Ok(0);
    }
    let mut read = 0usize;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Ok(read);
        }
        let budget = max_bytes - read;
        let scan_len = available.len().min(budget);
        if let Some(nl_pos) = available[..scan_len].iter().position(|&b| b == b'\n') {
            let take = nl_pos + 1;
            out.extend_from_slice(&available[..take]);
            reader.consume(take);
            return Ok(read + take);
        }
        out.extend_from_slice(&available[..scan_len]);
        reader.consume(scan_len);
        read += scan_len;
        if read >= max_bytes {
            return Ok(read);
        }
    }
}

/// Read one binary frame from `reader`, returning `Ok(None)` on clean EOF at a frame boundary.
///
/// Rejects frames whose `length > max_frame_bytes` before allocating payload memory.
pub async fn read_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
    max_frame_bytes: usize,
) -> Result<Option<Frame>, ProtocolError> {
    let mut header = [0u8; FRAME_HEADER_LEN];
    let mut filled = 0usize;
    while filled < FRAME_HEADER_LEN {
        let n = reader.read(&mut header[filled..]).await?;
        if n == 0 {
            if filled == 0 {
                return Ok(None);
            }
            return Err(ProtocolError::UnexpectedEof);
        }
        filled += n;
    }

    let length = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
    let kind = FrameKind::try_from(header[4])?;
    let id = u64::from_be_bytes([
        header[5], header[6], header[7], header[8], header[9], header[10], header[11], header[12],
    ]);

    if (length as usize) > max_frame_bytes {
        return Err(ProtocolError::FrameTooLarge {
            length,
            max_bytes: max_frame_bytes,
        });
    }

    let mut payload = vec![0u8; length as usize];
    if length > 0 {
        reader.read_exact(&mut payload).await.map_err(|err| {
            if err.kind() == std::io::ErrorKind::UnexpectedEof {
                ProtocolError::UnexpectedEof
            } else {
                ProtocolError::Io(err)
            }
        })?;
    }

    Ok(Some(Frame { kind, id, payload }))
}

/// Write one binary frame to `writer` (without flushing, so callers can batch flushes).
pub async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    frame: &Frame,
    max_frame_bytes: usize,
) -> Result<(), ProtocolError> {
    if frame.payload.len() > max_frame_bytes {
        return Err(ProtocolError::FrameTooLarge {
            length: u32::try_from(frame.payload.len()).unwrap_or(u32::MAX),
            max_bytes: max_frame_bytes,
        });
    }
    let length = u32::try_from(frame.payload.len()).map_err(|_| ProtocolError::FrameTooLarge {
        length: u32::MAX,
        max_bytes: max_frame_bytes,
    })?;
    let mut header = [0u8; FRAME_HEADER_LEN];
    header[0..4].copy_from_slice(&length.to_be_bytes());
    header[4] = frame.kind as u8;
    header[5..13].copy_from_slice(&frame.id.to_be_bytes());
    writer.write_all(&header).await?;
    if !frame.payload.is_empty() {
        writer.write_all(&frame.payload).await?;
    }
    Ok(())
}

// ============================================================================
// Typed Wire Errors
// ============================================================================

/// Structured error preserved across the helper wire boundary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Error)]
#[serde(tag = "code", rename_all = "snake_case", deny_unknown_fields)]
pub enum HelperWireError {
    #[error("file modified on disk (CAS conflict): {message}")]
    FileConflict {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        current_hash: Option<String>,
        message: String,
    },
    #[error("not found: {message}")]
    NotFound { message: String },
    #[error("permission denied: {message}")]
    PermissionDenied { message: String },
    #[error("invalid path: {message}")]
    InvalidPath { message: String },
    #[error("path escapes project root: {message}")]
    PathOutsideRoot { message: String },
    #[error("not a directory: {message}")]
    NotADirectory { message: String },
    #[error("not a regular file: {message}")]
    NotAFile { message: String },
    #[error("binary file: {message}")]
    BinaryFile { message: String },
    #[error("file size {size} exceeds limit of {max_bytes} bytes: {message}")]
    FileTooLarge {
        size: u64,
        max_bytes: u64,
        message: String,
    },
    #[error("response payload ({length} bytes) exceeds maximum frame size ({max_bytes} bytes): {message}")]
    FrameTooLarge {
        length: u64,
        max_bytes: u64,
        message: String,
    },
    #[error("unsupported image format: {message}")]
    UnsupportedImageFormat { message: String },
    #[error("unsupported operation: {message}")]
    Unsupported { message: String },
    #[error("invalid argument: {message}")]
    InvalidArgument { message: String },
    #[error("request cancelled: {message}")]
    Cancelled { message: String },
    #[error("too many in-flight requests (max {max_in_flight}): {message}")]
    TooManyInFlight {
        max_in_flight: usize,
        message: String,
    },
    #[error("protocol error: {message}")]
    ProtocolError { message: String },
    #[error("watch not found: {message}")]
    WatchNotFound { message: String },
    #[error("terminal not found: {message}")]
    PtyNotFound { message: String },
    #[error("terminal is closed: {message}")]
    PtyClosed { message: String },
    #[error("session is archived: {message}")]
    SessionArchived { message: String },
    #[error("I/O error: {message}")]
    Io { message: String },
    #[error("internal helper error: {message}")]
    Internal { message: String },
}

impl From<HostFsError> for HelperWireError {
    fn from(err: HostFsError) -> Self {
        match err {
            HostFsError::UnsupportedRemote(msg) => Self::Unsupported { message: msg },
            HostFsError::PathOutsideRoot(msg) => Self::PathOutsideRoot { message: msg },
            HostFsError::InvalidPath(msg) => Self::InvalidPath { message: msg },
            HostFsError::NotFound(msg) => Self::NotFound { message: msg },
            HostFsError::NotADirectory(msg) => Self::NotADirectory { message: msg },
            HostFsError::NotAFile(msg) => Self::NotAFile { message: msg },
            HostFsError::BinaryFile(msg) => Self::BinaryFile { message: msg },
            HostFsError::FileTooLarge { size, max_bytes } => Self::FileTooLarge {
                size,
                max_bytes,
                message: format!("file size {size} exceeds limit of {max_bytes} bytes"),
            },
            HostFsError::UnsupportedImageFormat(msg) => Self::UnsupportedImageFormat { message: msg },
            HostFsError::FileConflict { current_hash } => Self::FileConflict {
                current_hash,
                message: "file modified on disk (CAS conflict)".to_string(),
            },
            HostFsError::Io(io_err) => {
                if io_err.kind() == std::io::ErrorKind::PermissionDenied {
                    Self::PermissionDenied {
                        message: io_err.to_string(),
                    }
                } else if io_err.kind() == std::io::ErrorKind::NotFound {
                    Self::NotFound {
                        message: io_err.to_string(),
                    }
                } else {
                    Self::Io {
                        message: io_err.to_string(),
                    }
                }
            }
        }
    }
}

impl HelperWireError {
    /// Convert back to [`HostFsError`], preserving CAS conflict hashes and typed variants.
    pub fn into_host_fs_error(self) -> HostFsError {
        match self {
            Self::FileConflict { current_hash, .. } => HostFsError::FileConflict { current_hash },
            Self::NotFound { message } => HostFsError::NotFound(message),
            Self::PermissionDenied { message } => {
                HostFsError::Io(std::io::Error::new(std::io::ErrorKind::PermissionDenied, message))
            }
            Self::InvalidPath { message } => HostFsError::InvalidPath(message),
            Self::PathOutsideRoot { message } => HostFsError::PathOutsideRoot(message),
            Self::NotADirectory { message } => HostFsError::NotADirectory(message),
            Self::NotAFile { message } => HostFsError::NotAFile(message),
            Self::BinaryFile { message } => HostFsError::BinaryFile(message),
            Self::FileTooLarge {
                size, max_bytes, ..
            } => HostFsError::FileTooLarge { size, max_bytes },
            Self::FrameTooLarge { message, .. } => HostFsError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                message,
            )),
            Self::UnsupportedImageFormat { message } => HostFsError::UnsupportedImageFormat(message),
            Self::Unsupported { message } => HostFsError::UnsupportedRemote(message),
            other => HostFsError::Io(std::io::Error::other(other.to_string())),
        }
    }

    /// Convert back to [`WatcherError`], preserving typed watcher errors across the wire.
    pub fn into_watcher_error(self) -> WatcherError {
        match self {
            Self::Unsupported { message } => WatcherError::UnsupportedRemote(message),
            Self::PathOutsideRoot { message } => WatcherError::PathOutsideRoot(message),
            Self::InvalidPath { message } => WatcherError::InvalidPath(message),
            Self::NotFound { message } => WatcherError::NotFound(message),
            Self::NotADirectory { message } => WatcherError::NotADirectory(message),
            Self::WatchNotFound { message } => WatcherError::WatchNotFound(message),
            Self::PermissionDenied { message } => {
                WatcherError::Io(std::io::Error::new(std::io::ErrorKind::PermissionDenied, message))
            }
            Self::Internal { message } => WatcherError::Notify(message),
            other => WatcherError::Io(std::io::Error::other(other.to_string())),
        }
    }
}

impl From<WatcherError> for HelperWireError {
    fn from(err: WatcherError) -> Self {
        match err {
            WatcherError::UnsupportedRemote(msg) => Self::Unsupported { message: msg },
            WatcherError::PathOutsideRoot(msg) => Self::PathOutsideRoot { message: msg },
            WatcherError::InvalidPath(msg) => Self::InvalidPath { message: msg },
            WatcherError::NotFound(msg) => Self::NotFound { message: msg },
            WatcherError::NotADirectory(msg) => Self::NotADirectory { message: msg },
            WatcherError::WatchNotFound(msg) => Self::WatchNotFound { message: msg },
            WatcherError::Notify(msg) => Self::Internal { message: msg },
            WatcherError::Io(io_err) => {
                if io_err.kind() == std::io::ErrorKind::PermissionDenied {
                    Self::PermissionDenied {
                        message: io_err.to_string(),
                    }
                } else {
                    Self::Io {
                        message: io_err.to_string(),
                    }
                }
            }
        }
    }
}

impl From<PtyError> for HelperWireError {
    fn from(err: PtyError) -> Self {
        match err {
            PtyError::UnsupportedRemote(msg) => Self::Unsupported { message: msg },
            PtyError::SessionArchived(msg) => Self::SessionArchived { message: msg },
            PtyError::PathOutsideRoot(msg) => Self::PathOutsideRoot { message: msg },
            PtyError::InvalidArgument(msg) => Self::InvalidArgument { message: msg },
            PtyError::NotFound(msg) => Self::PtyNotFound { message: msg },
            PtyError::TerminalClosed(msg) => Self::PtyClosed { message: msg },
            PtyError::Io(msg) => Self::Io { message: msg },
        }
    }
}

// ============================================================================
// Control RPC Requests, Responses, and Server-Pushed Events
// ============================================================================

/// Control RPC request sent from Polytome to `pt-ssh-helper`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum ControlRequest {
    // --- Core / Transport / Diagnostics (H2) ---
    Hello {
        client_protocol_version: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        config_path_override: Option<String>,
    },
    Ping {
        nonce: u64,
    },
    Echo {
        payload: String,
    },
    /// Delay for `delay_ms` unless cancelled (used for concurrency/cancellation tests).
    Sleep {
        delay_ms: u64,
    },
    /// Start a synthetic raw-binary download on `stream_id` (used for flow-control &
    /// fair-scheduling verification).
    BulkDownloadStart {
        stream_id: u64,
        total_bytes: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        chunk_bytes: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pattern_byte: Option<u8>,
    },
    /// Receive a raw-binary upload on `stream_id` until `StreamEnd`, returning byte count & SHA-256.
    BulkUploadStart {
        stream_id: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_bytes: Option<u64>,
    },

    // --- Filesystem & File Links (H5) ---
    FsList {
        root: String,
        rel_path: String,
    },
    FsStat {
        root: String,
        rel_path: String,
    },
    FsReadText {
        root: String,
        rel_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_bytes: Option<usize>,
    },
    FsReadImage {
        root: String,
        rel_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_bytes: Option<usize>,
    },
    FsWriteTextCas {
        root: String,
        rel_path: String,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_sha256: Option<String>,
    },
    FsCatalog {
        root: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_entries: Option<usize>,
    },
    FsSearchProjectFiles {
        root: String,
        query: String,
        #[serde(default)]
        include_ignored: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<usize>,
    },
    ResolveTranscriptPaths {
        project_root: String,
        candidates: Vec<String>,
        #[serde(default)]
        evidence: Vec<EvidenceEntry>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_index: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt_id: Option<String>,
        #[serde(default)]
        literal: bool,
    },

    // --- File Watching (H6) ---
    FsWatchStart {
        root: String,
        paths: Vec<String>,
    },
    FsWatchUpdate {
        watch_id: String,
        paths: Vec<String>,
    },
    FsWatchStop {
        watch_id: String,
    },

    // --- Integrated Terminal / PTY (H2 lifecycle + H7) ---
    PtySpawn {
        session_key: String,
        project_root: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cols: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rows: Option<u16>,
    },
    PtyAttach {
        terminal_id: String,
    },
    PtyWrite {
        terminal_id: String,
        data_base64: String,
    },
    PtyResize {
        terminal_id: String,
        cols: u16,
        rows: u16,
    },
    PtyClose {
        terminal_id: String,
    },
    PtyList {
        session_key: String,
    },

    // --- Artifacts, Subassets & Export (H8) ---
    ScratchScan {
        session_dir: String,
    },
    ArtifactReadSubasset {
        stream_id: u64,
        project_path: String,
        #[serde(default)]
        declared_cwds: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_dir: Option<String>,
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        data_path: Option<String>,
        artifact_path: String,
        subasset_rel_path: String,
    },
    ExportSessionStart {
        stream_id: u64,
        session_id: String,
        format: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        data_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        polytoken_bin: Option<String>,
    },

    // --- Chunked Attachments (H9) ---
    UploadAttachmentStart {
        stream_id: u64,
        session_dir: String,
        filename: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_bytes: Option<u64>,
    },

    // --- Prompt History (H10) ---
    PromptHistoryRead {
        project_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        config_path_override: Option<String>,
    },
    PromptHistoryAppend {
        project_path: String,
        prompt: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        entry_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        config_path_override: Option<String>,
    },

    // --- Config Watching (H11) ---
    ConfigWatchStart {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        config_path_override: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        debounce_ms: Option<u64>,
    },
    ConfigWatchStop,
    ConfigFingerprint {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        config_path_override: Option<String>,
    },
}

impl ControlRequest {
    /// Returns the bulk stream ID associated with this request, if any.
    pub fn associated_stream_id(&self) -> Option<u64> {
        match self {
            Self::BulkDownloadStart { stream_id, .. }
            | Self::BulkUploadStart { stream_id, .. }
            | Self::ArtifactReadSubasset { stream_id, .. }
            | Self::ExportSessionStart { stream_id, .. }
            | Self::UploadAttachmentStart { stream_id, .. } => Some(*stream_id),
            _ => None,
        }
    }
}

/// Strict wire DTO for [`TerminalInfo`] that rejects unknown nested fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WireTerminalInfo {
    pub terminal_id: String,
    pub stream_name: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub alive: bool,
}

impl From<TerminalInfo> for WireTerminalInfo {
    fn from(info: TerminalInfo) -> Self {
        Self {
            terminal_id: info.terminal_id,
            stream_name: info.stream_name,
            cwd: info.cwd,
            cols: info.cols,
            rows: info.rows,
            alive: info.alive,
        }
    }
}

impl From<WireTerminalInfo> for TerminalInfo {
    fn from(info: WireTerminalInfo) -> Self {
        Self {
            terminal_id: info.terminal_id,
            stream_name: info.stream_name,
            cwd: info.cwd,
            cols: info.cols,
            rows: info.rows,
            alive: info.alive,
        }
    }
}

/// Strict wire DTO for [`TerminalAttachResponse`] that rejects unknown nested fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WireTerminalAttachResponse {
    pub terminal: WireTerminalInfo,
    pub scrollback_base64: String,
    pub scrollback_seq: u64,
}

impl From<TerminalAttachResponse> for WireTerminalAttachResponse {
    fn from(resp: TerminalAttachResponse) -> Self {
        Self {
            terminal: resp.terminal.into(),
            scrollback_base64: resp.scrollback_base64,
            scrollback_seq: resp.scrollback_seq,
        }
    }
}

impl From<WireTerminalAttachResponse> for TerminalAttachResponse {
    fn from(resp: WireTerminalAttachResponse) -> Self {
        Self {
            terminal: resp.terminal.into(),
            scrollback_base64: resp.scrollback_base64,
            scrollback_seq: resp.scrollback_seq,
        }
    }
}

/// Control RPC response sent from `pt-ssh-helper` to Polytome.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum ControlResponse {
    Ok,
    Hello {
        protocol_version: u32,
        pid: u32,
        os: String,
        arch: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        home_dir: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        config_root: Option<String>,
    },
    Pong {
        nonce: u64,
    },
    Echo {
        payload: String,
    },
    StreamStarted {
        stream_id: u64,
        initial_window: u32,
    },
    BulkUploadComplete {
        stream_id: u64,
        bytes_received: u64,
        sha256: String,
    },

    // --- Filesystem & File Links ---
    FsList(FsListResponse),
    FsStat(FsEntry),
    FsReadText(FsReadResponse),
    FsReadImage(FsReadImageResponse),
    FsWriteTextCas(FsWriteResponse),
    FsCatalog(FsCatalogResponse),
    FsSearchProjectFiles(SearchSessionFilesResponse),
    ResolveTranscriptPaths(ResolveTranscriptPathsResponse),

    // --- File Watching ---
    FsWatch(FsWatchResponse),

    // --- Integrated Terminal / PTY ---
    PtySpawned {
        terminal: WireTerminalInfo,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pid: Option<u32>,
    },
    PtyAttach(WireTerminalAttachResponse),
    PtyList {
        terminals: Vec<WireTerminalInfo>,
    },

    // --- Artifacts & Uploads ---
    ScratchScan {
        artifacts: Vec<ArtifactEntry>,
    },
    ArtifactStreamStarted {
        stream_id: u64,
        initial_window: u32,
        resolved_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_rel_path: Option<String>,
        is_scratch: bool,
    },
    UploadAttachmentComplete {
        rel_path: String,
        bytes_written: u64,
        sha256: String,
    },

    // --- Prompt History ---
    PromptHistoryRead(PromptHistoryResponse),
    PromptHistoryAppend(AppendPromptHistoryResponse),

    // --- Config Watching ---
    ConfigWatchStarted {
        status: ConfigWatcherStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fingerprint: Option<String>,
    },
    ConfigWatchStatus(ConfigWatcherStatus),
    ConfigFingerprint {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        config_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fingerprint: Option<String>,
    },
}

/// Asynchronous server-pushed events (`FrameKind::Event`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case", deny_unknown_fields)]
pub enum HelperEvent {
    FsWatch {
        watch_id: String,
        payload: FsWatchEvent,
    },
    /// Explicit rescan signal emitted on watcher queue overflow (never drop silently).
    FsWatchOverflowRescan {
        watch_id: String,
    },
    PtyOutput {
        terminal_id: String,
        seq: u64,
        data_base64: String,
    },
    PtyOverflow {
        terminal_id: String,
        seq: u64,
        dropped: u64,
    },
    PtyExit {
        terminal_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exit_code: Option<i32>,
    },
    ConfigChanged {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        config_path: Option<String>,
        generation: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fingerprint: Option<String>,
    },
    ConfigWatchStatus {
        status: ConfigWatcherStatus,
    },
}

// ============================================================================
// Fair-Scheduled, Flow-Controlled Outbound Frame Writer
// ============================================================================

#[derive(Debug)]
enum StreamTerminal {
    End(Vec<u8>),
    Error(HelperWireError),
}

struct OutboundStreamState {
    chunks: VecDeque<Vec<u8>>,
    send_window: u32,
    terminal: Option<StreamTerminal>,
    cancelled: bool,
    in_round_robin: bool,
    space_notify: Arc<Notify>,
}

#[derive(Default)]
struct BulkStreamsState {
    streams: HashMap<u64, OutboundStreamState>,
    round_robin: VecDeque<u64>,
    closed: bool,
}

#[derive(Default)]
struct PendingWindowUpdates {
    credits: HashMap<u64, u32>,
    order: VecDeque<u64>,
    closed: bool,
}

#[derive(Default)]
struct PendingStreamCancels {
    /// Monotonic count of frames committed into `high_tx`.
    high_enqueued: u64,
    /// Pending `CancelStream` IDs mapped to the `high_enqueued` sequence that must be
    /// drained from `high_rx` before the cancel frame may be written.
    pending: HashMap<u64, u64>,
    order: VecDeque<u64>,
    closed: bool,
}

/// Error returned when enqueueing frames onto a closed [`FrameWriter`].
#[derive(Debug, Error)]
pub enum WriteQueueError {
    #[error("helper transport writer is closed")]
    Closed,
    #[error("stream {0} was cancelled")]
    StreamCancelled(u64),
    #[error(transparent)]
    Protocol(#[from] ProtocolError),
}

/// Fair-scheduled, per-stream flow-controlled outbound frame writer.
///
/// Control frames (`ControlRequest`, `ControlResponse`, `ControlError`, `CancelRequest`,
/// `CancelStream`, `WindowUpdate`, `Event`) are always drained ahead of bulk `StreamData` chunks.
/// Active bulk streams share bandwidth round-robin (at most one [`BULK_CHUNK_BYTES`]
/// chunk per turn before re-checking high-priority control frames) and respect each
/// stream's independent flow-control window.
#[derive(Clone)]
pub struct FrameWriter {
    high_tx: mpsc::Sender<(u64, Frame)>,
    stream_cancels: Arc<Mutex<PendingStreamCancels>>,
    window_updates: Arc<Mutex<PendingWindowUpdates>>,
    bulk: Arc<Mutex<BulkStreamsState>>,
    wake: Arc<Notify>,
    max_frame_bytes: usize,
}

/// Reserved slot in [`FrameWriter`]'s high-priority queue.
///
/// Dropping without calling [`Self::send`] releases the slot cleanly.
pub struct HighPriorityPermit<'a> {
    permit: mpsc::Permit<'a, (u64, Frame)>,
    fw: &'a FrameWriter,
}

impl HighPriorityPermit<'_> {
    /// Enqueue a high-priority frame synchronously using the reserved slot.
    pub fn send(self, frame: Frame) {
        {
            let mut guard = self
                .fw
                .stream_cancels
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.high_enqueued += 1;
            let seq = guard.high_enqueued;
            self.permit.send((seq, frame));
        }
        self.fw.wake.notify_one();
    }
}

/// Producer handle for sending raw binary data on one flow-controlled outbound stream.
pub struct OutboundStreamSender {
    stream_id: u64,
    bulk: Arc<Mutex<BulkStreamsState>>,
    wake: Arc<Notify>,
    space_notify: Arc<Notify>,
    chunk_size: usize,
    finished: bool,
}

impl FrameWriter {
    /// Spawn the background writer task over `writer`.
    pub fn spawn<W: AsyncWrite + Send + Unpin + 'static>(
        writer: W,
        max_frame_bytes: usize,
    ) -> (Self, JoinHandle<Result<(), ProtocolError>>) {
        let (high_tx, high_rx) = mpsc::channel(HIGH_PRIORITY_QUEUE_CAPACITY);
        let stream_cancels = Arc::new(Mutex::new(PendingStreamCancels::default()));
        let window_updates = Arc::new(Mutex::new(PendingWindowUpdates::default()));
        let bulk = Arc::new(Mutex::new(BulkStreamsState::default()));
        let wake = Arc::new(Notify::new());

        let handle = tokio::spawn(run_frame_writer(
            writer,
            high_rx,
            Arc::clone(&stream_cancels),
            Arc::clone(&window_updates),
            Arc::clone(&bulk),
            Arc::clone(&wake),
            max_frame_bytes,
        ));

        let fw = Self {
            high_tx,
            stream_cancels,
            window_updates,
            bulk,
            wake,
            max_frame_bytes,
        };
        (fw, handle)
    }

    /// Maximum payload bytes allowed per outbound frame.
    pub fn max_frame_bytes(&self) -> usize {
        self.max_frame_bytes
    }

    /// Reserve capacity in the high-priority outbound queue before registering request state.
    ///
    /// Dropping the returned permit releases capacity without enqueuing a frame.
    pub async fn reserve_high(&self) -> Result<HighPriorityPermit<'_>, WriteQueueError> {
        let permit = self
            .high_tx
            .reserve()
            .await
            .map_err(|_| WriteQueueError::Closed)?;
        Ok(HighPriorityPermit { permit, fw: self })
    }

    /// Enqueue a high-priority frame (control RPC, cancel, window update, or event).
    pub async fn send_high(&self, frame: Frame) -> Result<(), WriteQueueError> {
        if frame.payload.len() > self.max_frame_bytes {
            return Err(WriteQueueError::Protocol(ProtocolError::FrameTooLarge {
                length: u32::try_from(frame.payload.len()).unwrap_or(u32::MAX),
                max_bytes: self.max_frame_bytes,
            }));
        }
        let permit = self.reserve_high().await?;
        permit.send(frame);
        Ok(())
    }

    /// Try to enqueue a high-priority frame without awaiting (best-effort, e.g. from `Drop`).
    pub fn try_send_high(&self, frame: Frame) -> Result<(), WriteQueueError> {
        if frame.payload.len() > self.max_frame_bytes {
            return Err(WriteQueueError::Protocol(ProtocolError::FrameTooLarge {
                length: u32::try_from(frame.payload.len()).unwrap_or(u32::MAX),
                max_bytes: self.max_frame_bytes,
            }));
        }
        let permit = self
            .high_tx
            .try_reserve()
            .map_err(|_| WriteQueueError::Closed)?;
        {
            let mut guard = self
                .stream_cancels
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.high_enqueued += 1;
            let seq = guard.high_enqueued;
            permit.send((seq, frame));
        }
        self.wake.notify_one();
        Ok(())
    }

    /// Queue a `CancelStream` frame for `stream_id` without dropping under backpressure.
    ///
    /// Duplicate cancellations for the same stream coalesce into a single frame drained
    /// ahead of bulk data frames, while preserving ordering behind any high-priority
    /// control frames (such as `BulkDownloadStart`) that were already enqueued.
    pub fn queue_cancel_stream(&self, stream_id: u64) -> Result<(), WriteQueueError> {
        let mut guard = self
            .stream_cancels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.closed {
            return Err(WriteQueueError::Closed);
        }
        let barrier = guard.high_enqueued;
        match guard.pending.entry(stream_id) {
            std::collections::hash_map::Entry::Occupied(mut entry) => {
                *entry.get_mut() = barrier;
            }
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(barrier);
                guard.order.push_back(stream_id);
            }
        }
        drop(guard);
        self.wake.notify_one();
        Ok(())
    }

    /// Queue a flow-control `WindowUpdate` credit increment for `stream_id`.
    ///
    /// Credits for the same stream coalesce in a per-stream map drained by the writer task
    /// ahead of bulk data so flow-control credit is never dropped under outbound backpressure.
    pub fn queue_window_update(&self, stream_id: u64, delta: u32) -> Result<(), WriteQueueError> {
        if delta == 0 {
            return Ok(());
        }
        let mut guard = self
            .window_updates
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.closed {
            return Err(WriteQueueError::Closed);
        }
        match guard.credits.entry(stream_id) {
            std::collections::hash_map::Entry::Occupied(mut entry) => {
                *entry.get_mut() = entry.get().saturating_add(delta);
            }
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(delta);
                guard.order.push_back(stream_id);
            }
        }
        drop(guard);
        self.wake.notify_one();
        Ok(())
    }

    /// Register a new flow-controlled outbound bulk stream.
    pub fn open_outbound_stream(
        &self,
        stream_id: u64,
        initial_window: u32,
        chunk_size: usize,
    ) -> Result<OutboundStreamSender, WriteQueueError> {
        let chunk_size = chunk_size
            .clamp(1, BULK_CHUNK_BYTES)
            .min(self.max_frame_bytes.max(1));
        let space_notify = Arc::new(Notify::new());
        let mut guard = self
            .bulk
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.closed {
            return Err(WriteQueueError::Closed);
        }
        guard.streams.insert(
            stream_id,
            OutboundStreamState {
                chunks: VecDeque::new(),
                send_window: initial_window,
                terminal: None,
                cancelled: false,
                in_round_robin: false,
                space_notify: Arc::clone(&space_notify),
            },
        );
        Ok(OutboundStreamSender {
            stream_id,
            bulk: Arc::clone(&self.bulk),
            wake: Arc::clone(&self.wake),
            space_notify,
            chunk_size,
            finished: false,
        })
    }

    /// Apply a peer `WindowUpdate` credit increment to an outbound stream.
    pub fn credit_stream_window(&self, stream_id: u64, delta: u32) {
        if delta == 0 {
            return;
        }
        let mut should_wake = false;
        let mut guard = self
            .bulk
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(stream) = guard.streams.get_mut(&stream_id) {
            stream.send_window = stream.send_window.saturating_add(delta);
            let has_work = !stream.chunks.is_empty() || stream.terminal.is_some();
            if has_work && !stream.in_round_robin {
                stream.in_round_robin = true;
                guard.round_robin.push_back(stream_id);
                should_wake = true;
            } else if has_work {
                should_wake = true;
            }
        }
        drop(guard);
        if should_wake {
            self.wake.notify_one();
        }
    }

    /// Cancel an outbound stream immediately, discarding queued data and waking producers.
    pub fn cancel_outbound_stream(&self, stream_id: u64) {
        let mut guard = self
            .bulk
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(stream) = guard.streams.get_mut(&stream_id) {
            stream.cancelled = true;
            stream.chunks.clear();
            stream.terminal = None;
            stream.space_notify.notify_waiters();
        }
        guard.streams.remove(&stream_id);
    }

    /// Number of currently active outbound bulk streams.
    pub fn active_outbound_stream_count(&self) -> usize {
        self.bulk
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .streams
            .len()
    }

    /// Mark the writer closed and wake any blocked outbound stream producers.
    pub fn mark_closed(&self) {
        {
            let mut sc = self
                .stream_cancels
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            sc.closed = true;
            sc.pending.clear();
            sc.order.clear();
        }
        {
            let mut wu = self
                .window_updates
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            wu.closed = true;
            wu.credits.clear();
            wu.order.clear();
        }
        let mut guard = self
            .bulk
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.closed = true;
        for stream in guard.streams.values() {
            stream.space_notify.notify_waiters();
        }
        guard.streams.clear();
        guard.round_robin.clear();
        drop(guard);
        self.wake.notify_one();
    }
}

impl OutboundStreamSender {
    /// Returns `true` if this stream has already been cancelled or the writer is closed.
    pub fn is_cancelled(&self) -> bool {
        let guard = self
            .bulk
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.closed {
            return true;
        }
        match guard.streams.get(&self.stream_id) {
            Some(stream) => stream.cancelled,
            None => true,
        }
    }

    /// Send raw bytes on this stream, chunking at `chunk_size` and backpressuring when
    /// the local buffer is full.
    pub async fn send_bytes(&mut self, mut data: &[u8]) -> Result<(), WriteQueueError> {
        while !data.is_empty() {
            let take = data.len().min(self.chunk_size);
            let chunk = data[..take].to_vec();
            data = &data[take..];

            loop {
                let notified = self.space_notify.notified();
                let enqueue_result = {
                    let mut guard = self
                        .bulk
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if guard.closed {
                        Err(WriteQueueError::Closed)
                    } else if let Some(stream) = guard.streams.get_mut(&self.stream_id) {
                        if stream.cancelled {
                            Err(WriteQueueError::StreamCancelled(self.stream_id))
                        } else if stream.chunks.len() < MAX_QUEUED_CHUNKS_PER_STREAM {
                            stream.chunks.push_back(chunk.clone());
                            if !stream.in_round_robin {
                                stream.in_round_robin = true;
                                guard.round_robin.push_back(self.stream_id);
                            }
                            Ok(true)
                        } else {
                            Ok(false)
                        }
                    } else {
                        Err(WriteQueueError::StreamCancelled(self.stream_id))
                    }
                };

                match enqueue_result {
                    Ok(true) => {
                        self.wake.notify_one();
                        break;
                    }
                    Ok(false) => {
                        notified.await;
                    }
                    Err(err) => return Err(err),
                }
            }
        }
        Ok(())
    }

    /// Signal clean `StreamEnd` after all previously queued bytes have been written.
    pub fn finish(mut self, trailer: Vec<u8>) -> Result<(), WriteQueueError> {
        self.finished = true;
        let mut guard = self
            .bulk
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.closed {
            return Err(WriteQueueError::Closed);
        }
        if let Some(stream) = guard.streams.get_mut(&self.stream_id) {
            if stream.cancelled {
                return Err(WriteQueueError::StreamCancelled(self.stream_id));
            }
            stream.terminal = Some(StreamTerminal::End(trailer));
            if !stream.in_round_robin {
                stream.in_round_robin = true;
                guard.round_robin.push_back(self.stream_id);
            }
        } else {
            return Err(WriteQueueError::StreamCancelled(self.stream_id));
        }
        drop(guard);
        self.wake.notify_one();
        Ok(())
    }

    /// Signal abnormal `StreamError`, dropping any remaining unsent data chunks.
    pub fn fail(mut self, error: HelperWireError) -> Result<(), WriteQueueError> {
        self.finished = true;
        let mut guard = self
            .bulk
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.closed {
            return Err(WriteQueueError::Closed);
        }
        if let Some(stream) = guard.streams.get_mut(&self.stream_id) {
            stream.chunks.clear();
            stream.terminal = Some(StreamTerminal::Error(error));
            if !stream.in_round_robin {
                stream.in_round_robin = true;
                guard.round_robin.push_back(self.stream_id);
            }
        }
        drop(guard);
        self.wake.notify_one();
        Ok(())
    }
}

impl Drop for OutboundStreamSender {
    fn drop(&mut self) {
        if !self.finished {
            let mut guard = self
                .bulk
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(stream) = guard.streams.get_mut(&self.stream_id) {
                stream.chunks.clear();
                stream.terminal = Some(StreamTerminal::Error(HelperWireError::Cancelled {
                    message: "outbound stream dropped before completion".to_string(),
                }));
                if !stream.in_round_robin {
                    stream.in_round_robin = true;
                    guard.round_robin.push_back(self.stream_id);
                }
            }
            drop(guard);
            self.wake.notify_one();
        }
    }
}

async fn run_frame_writer<W: AsyncWrite + Unpin>(
    mut writer: W,
    mut high_rx: mpsc::Receiver<(u64, Frame)>,
    stream_cancels: Arc<Mutex<PendingStreamCancels>>,
    window_updates: Arc<Mutex<PendingWindowUpdates>>,
    bulk: Arc<Mutex<BulkStreamsState>>,
    wake: Arc<Notify>,
    max_frame_bytes: usize,
) -> Result<(), ProtocolError> {
    let mut high_closed = false;
    let mut high_drained: u64 = 0;

    let res = 'writer: loop {
        // 1. Always drain ready coalesced CancelStreams, WindowUpdates, and high-priority
        //    control frames ahead of bulk data. Each CancelStream waits until all
        //    high-priority frames queued before it have been written so a cancel never
        //    overtakes an earlier stream-initiating request (e.g. BulkDownloadStart).
        let mut wrote_any_high = false;
        while let Some(stream_id) =
            pop_ready_stream_cancel(&stream_cancels, high_drained, high_closed)
        {
            let frame = Frame::cancel_stream(stream_id);
            if let Err(err) = write_frame(&mut writer, &frame, max_frame_bytes).await {
                break 'writer Err(err);
            }
            wrote_any_high = true;
        }
        while let Some((stream_id, delta)) = pop_next_window_update(&window_updates) {
            let frame = Frame::window_update(stream_id, delta);
            if let Err(err) = write_frame(&mut writer, &frame, max_frame_bytes).await {
                break 'writer Err(err);
            }
            wrote_any_high = true;
        }
        let mut high_just_closed = false;
        while !high_closed {
            match high_rx.try_recv() {
                Ok((seq, frame)) => {
                    if let Err(err) = write_frame(&mut writer, &frame, max_frame_bytes).await {
                        break 'writer Err(err);
                    }
                    high_drained = seq;
                    wrote_any_high = true;
                }
                Err(mpsc::error::TryRecvError::Empty) => break,
                Err(mpsc::error::TryRecvError::Disconnected) => {
                    high_closed = true;
                    high_just_closed = true;
                    break;
                }
            }
        }
        while let Some(stream_id) =
            pop_ready_stream_cancel(&stream_cancels, high_drained, high_closed)
        {
            let frame = Frame::cancel_stream(stream_id);
            if let Err(err) = write_frame(&mut writer, &frame, max_frame_bytes).await {
                break 'writer Err(err);
            }
            wrote_any_high = true;
        }
        if wrote_any_high || high_just_closed {
            if wrote_any_high {
                if let Err(err) = writer.flush().await {
                    break 'writer Err(ProtocolError::Io(err));
                }
            }
            // Loop immediately to check if more high-priority frames arrived while flushing.
            continue;
        }

        // 2. Pop at most ONE ready bulk frame (round-robin across streams with window credit).
        let next_bulk_frame = pop_next_bulk_frame(&bulk);
        if let Some(frame) = next_bulk_frame {
            if let Err(err) = write_frame(&mut writer, &frame, max_frame_bytes).await {
                break 'writer Err(err);
            }
            if let Err(err) = writer.flush().await {
                break 'writer Err(ProtocolError::Io(err));
            }
            // Yield back to step 1 so any newly arrived high-priority control frame jumps ahead.
            continue;
        }

        if high_closed {
            // Check if any cancels, window updates, or bulk streams still have pending work.
            let has_pending_stream_cancels = {
                let guard = stream_cancels
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                !guard.order.is_empty()
            };
            let has_pending_window_updates = {
                let guard = window_updates
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                !guard.order.is_empty()
            };
            let has_active_streams = {
                let guard = bulk
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                !guard.streams.is_empty()
            };
            if !has_pending_stream_cancels && !has_pending_window_updates && !has_active_streams {
                break 'writer Ok(());
            }
        }

        // 3. Wait for either a high-priority frame, coalesced control frame, or bulk wakeup/credit.
        let notified = wake.notified();
        tokio::select! {
            biased;
            maybe_frame = high_rx.recv(), if !high_closed => {
                match maybe_frame {
                    Some((seq, frame)) => {
                        if let Err(err) = write_frame(&mut writer, &frame, max_frame_bytes).await {
                            break 'writer Err(err);
                        }
                        high_drained = seq;
                        if let Err(err) = writer.flush().await {
                            break 'writer Err(ProtocolError::Io(err));
                        }
                    }
                    None => {
                        high_closed = true;
                    }
                }
            }
            _ = notified => {}
        }
    };

    // Mark cancel, window-update, and bulk state closed so any blocked producers wake up immediately.
    {
        let mut sc = stream_cancels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        sc.closed = true;
        sc.pending.clear();
        sc.order.clear();
    }
    {
        let mut wu = window_updates
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        wu.closed = true;
        wu.credits.clear();
        wu.order.clear();
    }
    {
        let mut guard = bulk
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.closed = true;
        for stream in guard.streams.values() {
            stream.space_notify.notify_waiters();
        }
        guard.streams.clear();
        guard.round_robin.clear();
    }
    let _ = writer.shutdown().await;
    res
}

fn pop_ready_stream_cancel(
    stream_cancels: &Arc<Mutex<PendingStreamCancels>>,
    high_drained: u64,
    high_closed: bool,
) -> Option<u64> {
    let mut guard = stream_cancels
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut deferred = VecDeque::new();
    let mut ready = None;
    while let Some(stream_id) = guard.order.pop_front() {
        let Some(&barrier) = guard.pending.get(&stream_id) else {
            continue;
        };
        if high_closed || barrier <= high_drained {
            guard.pending.remove(&stream_id);
            ready = Some(stream_id);
            break;
        }
        deferred.push_back(stream_id);
    }
    while let Some(stream_id) = deferred.pop_back() {
        guard.order.push_front(stream_id);
    }
    ready
}

fn pop_next_window_update(window_updates: &Arc<Mutex<PendingWindowUpdates>>) -> Option<(u64, u32)> {
    let mut guard = window_updates
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    while let Some(stream_id) = guard.order.pop_front() {
        if let Some(delta) = guard.credits.remove(&stream_id) {
            if delta > 0 {
                return Some((stream_id, delta));
            }
        }
    }
    None
}

fn pop_next_bulk_frame(bulk: &Arc<Mutex<BulkStreamsState>>) -> Option<Frame> {
    let mut guard = bulk
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let attempts = guard.round_robin.len();
    for _ in 0..attempts {
        let stream_id = guard.round_robin.pop_front()?;
        let Some(stream) = guard.streams.get_mut(&stream_id) else {
            continue;
        };
        stream.in_round_robin = false;

        if stream.cancelled {
            guard.streams.remove(&stream_id);
            continue;
        }

        if let Some(front) = stream.chunks.front() {
            let window = stream.send_window as usize;
            if window == 0 {
                // Blocked on peer WindowUpdate; will be re-queued when credit arrives.
                continue;
            }
            let payload = if front.len() <= window {
                let chunk = stream.chunks.pop_front().expect("front checked");
                stream.send_window -= chunk.len() as u32;
                stream.space_notify.notify_one();
                chunk
            } else {
                // Split front chunk to fit remaining window.
                let front_mut = stream.chunks.front_mut().expect("front checked");
                let remainder = front_mut.split_off(window);
                let chunk = std::mem::replace(front_mut, remainder);
                stream.send_window = 0;
                chunk
            };

            let still_has_work = !stream.chunks.is_empty() || stream.terminal.is_some();
            if still_has_work && (stream.send_window > 0 || stream.chunks.is_empty()) {
                stream.in_round_robin = true;
                guard.round_robin.push_back(stream_id);
            }
            return Some(Frame::new(FrameKind::StreamData, stream_id, payload));
        }

        if let Some(terminal) = stream.terminal.take() {
            guard.streams.remove(&stream_id);
            return match terminal {
                StreamTerminal::End(trailer) => {
                    Some(Frame::new(FrameKind::StreamEnd, stream_id, trailer))
                }
                StreamTerminal::Error(err) => {
                    let payload = serde_json::to_vec(&err).unwrap_or_default();
                    Some(Frame::new(FrameKind::StreamError, stream_id, payload))
                }
            };
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn ready_marker_tolerates_bounded_banner_and_preserves_following_frames() {
        let mut wire = Vec::new();
        wire.extend_from_slice(b"Welcome to Ubuntu 24.04 LTS\r\n");
        wire.extend_from_slice(b"Last login: Fri Dec 25 2026 from 10.0.0.1\n");
        wire.extend_from_slice(format_ready_marker(HELPER_PROTOCOL_VERSION).as_bytes());
        let expected_frame = Frame::json(FrameKind::ControlResponse, 42, &ControlResponse::Pong { nonce: 7 })
            .expect("encode pong");
        write_frame(&mut wire, &expected_frame, MAX_FRAME_BYTES)
            .await
            .expect("write frame");

        let mut reader = BufReader::new(std::io::Cursor::new(wire));
        let version = read_ready_marker(&mut reader, MAX_BANNER_BYTES)
            .await
            .expect("ready marker");
        assert_eq!(version, HELPER_PROTOCOL_VERSION);

        let decoded = read_frame(&mut reader, MAX_FRAME_BYTES)
            .await
            .expect("read frame")
            .expect("frame present");
        assert_eq!(decoded, expected_frame);
    }

    #[tokio::test]
    async fn ready_marker_rejects_version_mismatch_and_oversized_banner() {
        let bad_version = format_ready_marker(HELPER_PROTOCOL_VERSION + 99);
        let mut reader = BufReader::new(std::io::Cursor::new(bad_version.into_bytes()));
        let err = read_ready_marker(&mut reader, MAX_BANNER_BYTES)
            .await
            .expect_err("version mismatch must fail");
        assert!(matches!(
            err,
            ProtocolError::ProtocolMismatch {
                expected: HELPER_PROTOCOL_VERSION,
                actual,
            } if actual == HELPER_PROTOCOL_VERSION + 99
        ));

        let garbage = vec![b'X'; 128];
        let mut reader = BufReader::new(std::io::Cursor::new(garbage));
        let err = read_ready_marker(&mut reader, 64)
            .await
            .expect_err("oversized banner must fail");
        assert!(matches!(err, ProtocolError::BannerTooLarge { max_bytes: 64 }));
    }

    #[tokio::test]
    async fn read_frame_rejects_oversized_length_before_allocating() {
        let mut raw = Vec::new();
        let huge_len: u32 = (MAX_FRAME_BYTES as u32) + 1;
        raw.extend_from_slice(&huge_len.to_be_bytes());
        raw.push(FrameKind::ControlRequest as u8);
        raw.extend_from_slice(&99u64.to_be_bytes());

        let mut cursor = std::io::Cursor::new(raw);
        let err = read_frame(&mut cursor, MAX_FRAME_BYTES)
            .await
            .expect_err("oversized frame must be rejected");
        assert!(matches!(
            err,
            ProtocolError::FrameTooLarge { length, max_bytes }
                if length == huge_len && max_bytes == MAX_FRAME_BYTES
        ));
    }

    #[test]
    fn host_fs_file_conflict_round_trips_losslessly() {
        let original = HostFsError::FileConflict {
            current_hash: Some("abc123def".to_string()),
        };
        let wire: HelperWireError = original.into();
        let json = serde_json::to_string(&wire).expect("serialize wire error");
        let decoded: HelperWireError = serde_json::from_str(&json).expect("deserialize wire error");
        let round_tripped = decoded.into_host_fs_error();
        assert!(matches!(
            round_tripped,
            HostFsError::FileConflict { current_hash: Some(ref h) } if h == "abc123def"
        ));
    }

    #[test]
    fn wire_types_reject_unknown_fields() {
        let bad_req = r#"{"op":"ping","nonce":1,"extra_field":true}"#;
        let err = serde_json::from_str::<ControlRequest>(bad_req)
            .expect_err("ControlRequest must reject unknown fields");
        assert!(err.to_string().contains("unknown field"), "unexpected err: {err}");

        let bad_resp = r#"{"op":"pong","nonce":1,"extra_field":123}"#;
        let err = serde_json::from_str::<ControlResponse>(bad_resp)
            .expect_err("ControlResponse must reject unknown fields");
        assert!(err.to_string().contains("unknown field"), "unexpected err: {err}");

        let bad_wire_err = r#"{"code":"not_found","message":"missing","extra":42}"#;
        let err = serde_json::from_str::<HelperWireError>(bad_wire_err)
            .expect_err("HelperWireError must reject unknown fields");
        assert!(err.to_string().contains("unknown field"), "unexpected err: {err}");

        let bad_event = r#"{"event":"pty_exit","terminal_id":"t1","unexpected":true}"#;
        let err = serde_json::from_str::<HelperEvent>(bad_event)
            .expect_err("HelperEvent must reject unknown fields");
        assert!(err.to_string().contains("unknown field"), "unexpected err: {err}");

        // Nested unknown fields inside TerminalInfo / TerminalAttachResponse must also be rejected.
        let bad_pty_spawned = r#"{
            "op":"pty_spawned",
            "terminal":{"terminal_id":"t1","stream_name":"terminal:t1","cwd":"/tmp","cols":80,"rows":24,"alive":true,"nested_extra":1}
        }"#;
        let err = serde_json::from_str::<ControlResponse>(bad_pty_spawned)
            .expect_err("ControlResponse::PtySpawned must reject unknown nested terminal fields");
        assert!(err.to_string().contains("unknown field"), "unexpected err: {err}");

        let bad_pty_list = r#"{
            "op":"pty_list",
            "terminals":[{"terminal_id":"t1","stream_name":"terminal:t1","cwd":"/tmp","cols":80,"rows":24,"alive":true,"nested_extra":true}]
        }"#;
        let err = serde_json::from_str::<ControlResponse>(bad_pty_list)
            .expect_err("ControlResponse::PtyList must reject unknown nested terminal fields");
        assert!(err.to_string().contains("unknown field"), "unexpected err: {err}");

        let bad_pty_attach = r#"{
            "op":"pty_attach",
            "terminal":{"terminal_id":"t1","stream_name":"terminal:t1","cwd":"/tmp","cols":80,"rows":24,"alive":true,"nested_extra":"x"},
            "scrollback_base64":"",
            "scrollback_seq":0
        }"#;
        let err = serde_json::from_str::<ControlResponse>(bad_pty_attach)
            .expect_err("ControlResponse::PtyAttach must reject unknown nested terminal fields");
        assert!(err.to_string().contains("unknown field"), "unexpected err: {err}");
    }

    #[tokio::test]
    async fn protocol_version_is_v2_and_rejects_v1_ready_marker() {
        assert_eq!(HELPER_PROTOCOL_VERSION, 2);
        let legacy_marker = b"PT-SSH-HELPER-READY v1\n".to_vec();
        let mut reader = BufReader::new(std::io::Cursor::new(legacy_marker));
        let err = read_ready_marker(&mut reader, MAX_BANNER_BYTES)
            .await
            .expect_err("legacy v1 ready marker must be rejected");
        assert!(matches!(
            err,
            ProtocolError::ProtocolMismatch {
                expected: 2,
                actual: 1,
            }
        ));
    }

    #[tokio::test]
    async fn cancel_stream_coalesces_and_is_never_dropped_under_outbound_backpressure() {
        let (mut reader_end, writer_end) = tokio::io::duplex(32);
        let (fw, writer_handle) = FrameWriter::spawn(writer_end, MAX_FRAME_BYTES);

        let mut queued_pings = 0usize;
        let payload = vec![0x42u8; 64];
        loop {
            let frame = Frame::new(FrameKind::ControlRequest, queued_pings as u64 + 1, payload.clone());
            if fw.try_send_high(frame).is_err() {
                break;
            }
            queued_pings += 1;
            if queued_pings > HIGH_PRIORITY_QUEUE_CAPACITY + 64 {
                panic!("expected high-priority queue to saturate under backpressure");
            }
        }
        assert!(queued_pings >= HIGH_PRIORITY_QUEUE_CAPACITY);

        // Even while high_tx is completely full, queue_cancel_stream must never drop cancellations.
        fw.queue_cancel_stream(7)
            .expect("first cancel_stream must succeed under backpressure");
        fw.queue_cancel_stream(7)
            .expect("duplicate cancel_stream must coalesce");
        fw.queue_cancel_stream(9)
            .expect("independent cancel_stream must succeed");

        drop(fw);

        let mut cancelled_ids = Vec::new();
        let mut seen_pings = 0usize;
        while let Some(frame) = read_frame(&mut reader_end, MAX_FRAME_BYTES)
            .await
            .expect("read frame")
        {
            match frame.kind {
                FrameKind::CancelStream => cancelled_ids.push(frame.id),
                FrameKind::ControlRequest => seen_pings += 1,
                other => panic!("unexpected frame kind: {other:?}"),
            }
        }

        writer_handle
            .await
            .expect("writer task join")
            .expect("writer task ok");
        assert_eq!(cancelled_ids, vec![7, 9]);
        assert_eq!(seen_pings, queued_pings);
    }

    #[tokio::test]
    async fn cancel_stream_never_overtakes_bulk_download_start_under_backpressure() {
        // Tiny duplex buffer so the writer immediately stalls on the transport.
        let (mut reader_end, writer_end) = tokio::io::duplex(32);
        let (fw, writer_handle) = FrameWriter::spawn(writer_end, MAX_FRAME_BYTES);

        // Queue an initial large control frame so the writer task is blocked mid-write,
        // ensuring subsequent high-priority frames sit in high_tx behind backpressure.
        let filler = Frame::json(
            FrameKind::ControlRequest,
            1,
            &ControlRequest::Echo {
                payload: "x".repeat(256),
            },
        )
        .expect("encode filler");
        fw.send_high(filler).await.expect("send filler");

        let start_frame = Frame::json(
            FrameKind::ControlRequest,
            2,
            &ControlRequest::BulkDownloadStart {
                stream_id: 42,
                total_bytes: 1024 * 1024,
                chunk_bytes: Some(BULK_CHUNK_BYTES as u32),
                pattern_byte: Some(0xAB),
            },
        )
        .expect("encode BulkDownloadStart");
        fw.send_high(start_frame)
            .await
            .expect("send BulkDownloadStart");

        // Immediately cancel stream 42 (simulating InboundStream::drop right after enqueueing).
        fw.queue_cancel_stream(42)
            .expect("queue_cancel_stream under backpressure");

        // Enqueue a second start + immediate cancel to verify repeated sequencing.
        let start_frame_2 = Frame::json(
            FrameKind::ControlRequest,
            3,
            &ControlRequest::BulkDownloadStart {
                stream_id: 43,
                total_bytes: 1024 * 1024,
                chunk_bytes: Some(BULK_CHUNK_BYTES as u32),
                pattern_byte: Some(0xCD),
            },
        )
        .expect("encode second BulkDownloadStart");
        fw.send_high(start_frame_2)
            .await
            .expect("send second BulkDownloadStart");
        fw.queue_cancel_stream(43)
            .expect("queue second cancel_stream under backpressure");

        drop(fw);

        let mut observed = Vec::new();
        while let Some(frame) = read_frame(&mut reader_end, MAX_FRAME_BYTES)
            .await
            .expect("read frame")
        {
            observed.push((frame.kind, frame.id));
        }

        writer_handle
            .await
            .expect("writer task join")
            .expect("writer clean exit");

        let start_42_pos = observed
            .iter()
            .position(|&(kind, id)| kind == FrameKind::ControlRequest && id == 2)
            .expect("BulkDownloadStart(42) must be written");
        let cancel_42_pos = observed
            .iter()
            .position(|&(kind, id)| kind == FrameKind::CancelStream && id == 42)
            .expect("CancelStream(42) must be written");
        assert!(
            start_42_pos < cancel_42_pos,
            "CancelStream(42) overtook BulkDownloadStart(42): {observed:?}"
        );

        let start_43_pos = observed
            .iter()
            .position(|&(kind, id)| kind == FrameKind::ControlRequest && id == 3)
            .expect("BulkDownloadStart(43) must be written");
        let cancel_43_pos = observed
            .iter()
            .position(|&(kind, id)| kind == FrameKind::CancelStream && id == 43)
            .expect("CancelStream(43) must be written");
        assert!(
            start_43_pos < cancel_43_pos,
            "CancelStream(43) overtook BulkDownloadStart(43): {observed:?}"
        );
    }

    #[tokio::test]
    async fn window_updates_coalesce_and_are_never_dropped_under_outbound_backpressure() {
        // Tiny duplex buffer so the writer immediately backpressures on the transport.
        let (mut reader_end, writer_end) = tokio::io::duplex(32);
        let (fw, writer_handle) = FrameWriter::spawn(writer_end, MAX_FRAME_BYTES);

        // Saturate the high-priority mpsc queue until try_send_high returns Closed/Full.
        let mut queued_pings = 0usize;
        let payload = vec![0x42u8; 64];
        loop {
            let frame = Frame::new(FrameKind::ControlRequest, queued_pings as u64 + 1, payload.clone());
            if fw.try_send_high(frame).is_err() {
                break;
            }
            queued_pings += 1;
            if queued_pings > HIGH_PRIORITY_QUEUE_CAPACITY + 64 {
                panic!("expected high-priority queue to saturate under backpressure");
            }
        }
        assert!(queued_pings >= HIGH_PRIORITY_QUEUE_CAPACITY);

        // Even while high_tx is completely full, queue_window_update must never drop credit.
        fw.queue_window_update(7, STREAM_WINDOW_LOW_WATER)
            .expect("first window update must succeed under backpressure");
        fw.queue_window_update(7, STREAM_WINDOW_LOW_WATER)
            .expect("second window update must coalesce under backpressure");
        fw.queue_window_update(9, 16_384)
            .expect("independent stream window update must succeed");

        drop(fw);

        let mut total_credit_7 = 0u32;
        let mut total_credit_9 = 0u32;
        let mut seen_pings = 0usize;
        while let Some(frame) = read_frame(&mut reader_end, MAX_FRAME_BYTES)
            .await
            .expect("read frame")
        {
            match frame.kind {
                FrameKind::WindowUpdate => {
                    let delta = frame.parse_window_update().expect("parse window update");
                    if frame.id == 7 {
                        total_credit_7 += delta;
                    } else if frame.id == 9 {
                        total_credit_9 += delta;
                    }
                }
                FrameKind::ControlRequest => {
                    seen_pings += 1;
                }
                other => panic!("unexpected frame kind: {other:?}"),
            }
        }

        writer_handle
            .await
            .expect("writer task join")
            .expect("writer clean exit");
        assert_eq!(seen_pings, queued_pings);
        assert_eq!(total_credit_7, DEFAULT_STREAM_WINDOW_BYTES);
        assert_eq!(total_credit_9, 16_384);

        // Verify closed writer propagates WriteQueueError::Closed cleanly.
        let (_r2, w2) = tokio::io::duplex(64);
        let (fw2, _h2) = FrameWriter::spawn(w2, MAX_FRAME_BYTES);
        fw2.mark_closed();
        assert!(matches!(
            fw2.queue_window_update(1, STREAM_WINDOW_LOW_WATER),
            Err(WriteQueueError::Closed)
        ));
    }
}

//! Server-Sent Events reader for the daemon's two SSE streams.

use std::pin::Pin;

use futures_util::Stream;
use futures_util::StreamExt;
use pt_wire::{
    decode_strict, DaemonEventEnvelope, StrictDecoded, SyncEventEnvelope, SyncRecordV1,
    UnknownWireDiagnostic, WireStreamKind,
};

use crate::error::ClientError;

/// One decoded wire frame, or a synthetic diagnostic when a frame failed to decode.
#[derive(Debug, Clone)]
pub enum WireFrame<T> {
    Decoded(StrictDecoded<T>),
    Diagnostic(UnknownWireDiagnostic),
}

struct SseReader {
    body: Pin<Box<dyn Stream<Item = Result<Vec<u8>, reqwest::Error>> + Send>>,
    buffer: Vec<u8>,
    pending_data: Vec<String>,
    eof: bool,
}

impl SseReader {
    fn new(response: reqwest::Response) -> Self {
        let body = response
            .bytes_stream()
            .map(|chunk| chunk.map(|bytes| bytes.to_vec()));
        Self {
            body: Box::pin(body),
            buffer: Vec::new(),
            pending_data: Vec::new(),
            eof: false,
        }
    }

    fn next_line(buffer: &mut Vec<u8>) -> Option<String> {
        let newline = buffer.iter().position(|byte| *byte == b'\n')?;
        let mut line: Vec<u8> = buffer.drain(..=newline).collect();
        if line.last() == Some(&b'\n') {
            line.pop();
        }
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        Some(String::from_utf8_lossy(&line).into_owned())
    }

    async fn next_event(&mut self) -> Result<Option<String>, ClientError> {
        loop {
            while let Some(line) = Self::next_line(&mut self.buffer) {
                if line.is_empty() {
                    if !self.pending_data.is_empty() {
                        let data = self.pending_data.join("\n");
                        self.pending_data.clear();
                        return Ok(Some(data));
                    }
                    continue;
                }
                if let Some(rest) = line.strip_prefix("data:") {
                    let rest = rest.strip_prefix(' ').unwrap_or(rest);
                    self.pending_data.push(rest.to_string());
                }
                // Comments (leading ':') and event:/id:/retry: fields are ignored.
            }
            if self.eof {
                if !self.pending_data.is_empty() {
                    let data = self.pending_data.join("\n");
                    self.pending_data.clear();
                    return Ok(Some(data));
                }
                return Ok(None);
            }
            match self.body.next().await {
                Some(Ok(chunk)) => self.buffer.extend_from_slice(&chunk),
                Some(Err(error)) => return Err(ClientError::Transport(error.to_string())),
                None => self.eof = true,
            }
        }
    }
}

/// Streamed frames from `GET /events?after=<cursor>` decoded as `SyncRecordV1`.
pub struct SyncEventStream {
    reader: SseReader,
}

impl SyncEventStream {
    pub(crate) fn new(response: reqwest::Response) -> Self {
        Self {
            reader: SseReader::new(response),
        }
    }

    pub async fn next_frame(&mut self) -> Result<Option<WireFrame<SyncRecordV1>>, ClientError> {
        let Some(data) = self.reader.next_event().await? else {
            return Ok(None);
        };
        let is_wrapped = serde_json::from_str::<serde_json::Value>(&data)
            .ok()
            .and_then(|v| v.as_object().map(|m| m.contains_key("event")))
            .unwrap_or(false);
        if is_wrapped {
            match decode_strict::<SyncEventEnvelope>(WireStreamKind::Sync, &data) {
                Ok(decoded) => Ok(Some(WireFrame::Decoded(StrictDecoded {
                    value: decoded.value.event,
                    diagnostics: decoded.diagnostics,
                }))),
                Err(diagnostic) => Ok(Some(WireFrame::Diagnostic(diagnostic))),
            }
        } else {
            match decode_strict::<SyncRecordV1>(WireStreamKind::Sync, &data) {
                Ok(decoded) => Ok(Some(WireFrame::Decoded(decoded))),
                Err(diagnostic) => Ok(Some(WireFrame::Diagnostic(diagnostic))),
            }
        }
    }
}

/// Streamed frames from `GET /events` decoded as `DaemonEventEnvelope`.
pub struct DaemonEventStream {
    reader: SseReader,
}

impl DaemonEventStream {
    pub(crate) fn new(response: reqwest::Response) -> Self {
        Self {
            reader: SseReader::new(response),
        }
    }

    pub async fn next_frame(
        &mut self,
    ) -> Result<Option<WireFrame<DaemonEventEnvelope>>, ClientError> {
        let Some(data) = self.reader.next_event().await? else {
            return Ok(None);
        };
        match decode_strict::<DaemonEventEnvelope>(WireStreamKind::DaemonEvent, &data) {
            Ok(decoded) => Ok(Some(WireFrame::Decoded(decoded))),
            Err(diagnostic) => Ok(Some(WireFrame::Diagnostic(diagnostic))),
        }
    }
}

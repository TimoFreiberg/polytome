//! Remote [`pt_fleet::HostFs`] implementation backed by [`HelperClient`].
//!
//! Shares the exact same [`HostFs`] trait and typed [`HostFsError`] surface as
//! [`pt_fleet::LocalHostFs`], preserving CAS conflicts (`HostFsError::FileConflict`),
//! symlink escape rejections, and safe lost-save-reply semantics (never retrying writes
//! blindly after a transport disconnect).

use std::path::Path;

use pt_bridge::{
    EvidenceEntry, FsCatalogResponse, FsEntry, FsListResponse, FsReadImageResponse, FsReadResponse,
    FsWriteResponse, ResolveTranscriptPathsResponse, SearchSessionFilesResponse,
};
use pt_fleet::{BoxFuture, HostFs, HostFsError};

use crate::helper_client::{HelperClient, HelperClientError};
use crate::protocol::{ControlRequest, ControlResponse};

/// Helper-backed [`HostFs`] implementation for an SSH host.
#[derive(Clone)]
pub struct RemoteHostFs {
    host_id: String,
    client: HelperClient,
}

impl RemoteHostFs {
    pub fn new(host_id: impl Into<String>, client: HelperClient) -> Self {
        Self {
            host_id: host_id.into(),
            client,
        }
    }

    pub fn host_id(&self) -> &str {
        &self.host_id
    }

    pub fn client(&self) -> &HelperClient {
        &self.client
    }

    /// Resolve a batch of transcript link candidates on the remote host via `pt-ssh-helper`.
    pub async fn resolve_transcript_paths(
        &self,
        project_root: &Path,
        evidence: &[EvidenceEntry],
        turn_index: Option<u64>,
        prompt_id: Option<&str>,
        candidates: &[String],
        literal: bool,
    ) -> Result<ResolveTranscriptPathsResponse, HostFsError> {
        let resp = self
            .client
            .request(ControlRequest::ResolveTranscriptPaths {
                project_root: project_root.to_string_lossy().into_owned(),
                candidates: candidates.to_vec(),
                evidence: evidence.to_vec(),
                turn_index,
                prompt_id: prompt_id.map(str::to_string),
                literal,
            })
            .await
            .map_err(|err| map_client_error(&self.host_id, err))?;

        match resp {
            ControlResponse::ResolveTranscriptPaths(resolved) => Ok(resolved),
            _ => Err(unexpected_response_error("resolve_transcript_paths")),
        }
    }

    /// Search project files on the remote host via `pt-ssh-helper`, filtering on the helper
    /// before applying `limit` and honoring `include_ignored`.
    pub async fn search_project_files(
        &self,
        root: &Path,
        query: &str,
        include_ignored: bool,
        limit: Option<usize>,
    ) -> Result<SearchSessionFilesResponse, HostFsError> {
        let resp = self
            .client
            .request(ControlRequest::FsSearchProjectFiles {
                root: root.to_string_lossy().into_owned(),
                query: query.to_string(),
                include_ignored,
                limit,
            })
            .await
            .map_err(|err| map_client_error(&self.host_id, err))?;

        match resp {
            ControlResponse::FsSearchProjectFiles(found) => Ok(found),
            _ => Err(unexpected_response_error("fs_search_project_files")),
        }
    }
}

fn map_client_error(host_id: &str, err: HelperClientError) -> HostFsError {
    match err {
        HelperClientError::Remote(wire_err) => wire_err.into_host_fs_error(),
        HelperClientError::ProtocolMismatch { expected, actual } => HostFsError::UnsupportedRemote(
            format!("{host_id} (helper protocol mismatch: expected v{expected}, got v{actual})"),
        ),
        HelperClientError::Disconnected => HostFsError::Io(std::io::Error::new(
            std::io::ErrorKind::BrokenPipe,
            format!("SSH helper connection closed for {host_id}"),
        )),
        HelperClientError::Cancelled => HostFsError::Io(std::io::Error::new(
            std::io::ErrorKind::Interrupted,
            format!("SSH helper request cancelled for {host_id}"),
        )),
        HelperClientError::Timeout { timeout, .. } => HostFsError::Io(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            format!(
                "SSH helper request timed out on {host_id} after {}ms",
                timeout.as_millis()
            ),
        )),
        other => HostFsError::Io(std::io::Error::other(format!(
            "SSH helper error on {host_id}: {other}"
        ))),
    }
}

/// Map a `write_text_cas` error without ever retrying the write.
///
/// If the transport drops after the write request was sent, the remote write may or may not
/// have been committed; callers must reload/re-read the current hash rather than blindly
/// re-sending the CAS write.
fn map_cas_write_error(host_id: &str, rel_path: &str, err: HelperClientError) -> HostFsError {
    match err {
        HelperClientError::Remote(wire_err) => wire_err.into_host_fs_error(),
        HelperClientError::Disconnected | HelperClientError::Protocol(_) => {
            HostFsError::Io(std::io::Error::new(
                std::io::ErrorKind::ConnectionAborted,
                format!(
                    "lost SSH helper reply on {host_id} while saving {rel_path}; \
                     save outcome is unknown — reload the file to verify its current hash before retrying"
                ),
            ))
        }
        HelperClientError::Timeout { timeout, .. } => HostFsError::Io(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            format!(
                "SSH helper timed out on {host_id} after {}ms while saving {rel_path}; \
                 save outcome is unknown — reload the file to verify its current hash before retrying",
                timeout.as_millis()
            ),
        )),
        other => map_client_error(host_id, other),
    }
}

fn unexpected_response_error(expected: &'static str) -> HostFsError {
    HostFsError::Io(std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        format!("unexpected SSH helper response (expected {expected})"),
    ))
}

impl HostFs for RemoteHostFs {
    fn list<'a>(
        &'a self,
        root: &'a Path,
        rel_path: &'a str,
    ) -> BoxFuture<'a, Result<FsListResponse, HostFsError>> {
        let root_str = root.to_string_lossy().into_owned();
        let rel_path = rel_path.to_string();
        Box::pin(async move {
            let resp = self
                .client
                .request(ControlRequest::FsList {
                    root: root_str,
                    rel_path,
                })
                .await
                .map_err(|err| map_client_error(&self.host_id, err))?;
            match resp {
                ControlResponse::FsList(list) => Ok(list),
                _ => Err(unexpected_response_error("fs_list")),
            }
        })
    }

    fn stat<'a>(
        &'a self,
        root: &'a Path,
        rel_path: &'a str,
    ) -> BoxFuture<'a, Result<FsEntry, HostFsError>> {
        let root_str = root.to_string_lossy().into_owned();
        let rel_path = rel_path.to_string();
        Box::pin(async move {
            let resp = self
                .client
                .request(ControlRequest::FsStat {
                    root: root_str,
                    rel_path,
                })
                .await
                .map_err(|err| map_client_error(&self.host_id, err))?;
            match resp {
                ControlResponse::FsStat(entry) => Ok(entry),
                _ => Err(unexpected_response_error("fs_stat")),
            }
        })
    }

    fn read_text<'a>(
        &'a self,
        root: &'a Path,
        rel_path: &'a str,
        max_bytes: Option<usize>,
    ) -> BoxFuture<'a, Result<FsReadResponse, HostFsError>> {
        let root_str = root.to_string_lossy().into_owned();
        let rel_path = rel_path.to_string();
        Box::pin(async move {
            let resp = self
                .client
                .request(ControlRequest::FsReadText {
                    root: root_str,
                    rel_path,
                    max_bytes,
                })
                .await
                .map_err(|err| map_client_error(&self.host_id, err))?;
            match resp {
                ControlResponse::FsReadText(read) => Ok(read),
                _ => Err(unexpected_response_error("fs_read_text")),
            }
        })
    }

    fn read_image<'a>(
        &'a self,
        root: &'a Path,
        rel_path: &'a str,
        max_bytes: Option<usize>,
    ) -> BoxFuture<'a, Result<FsReadImageResponse, HostFsError>> {
        let root_str = root.to_string_lossy().into_owned();
        let rel_path = rel_path.to_string();
        Box::pin(async move {
            let resp = self
                .client
                .request(ControlRequest::FsReadImage {
                    root: root_str,
                    rel_path,
                    max_bytes,
                })
                .await
                .map_err(|err| map_client_error(&self.host_id, err))?;
            match resp {
                ControlResponse::FsReadImage(img) => Ok(img),
                _ => Err(unexpected_response_error("fs_read_image")),
            }
        })
    }

    fn write_text_cas<'a>(
        &'a self,
        root: &'a Path,
        rel_path: &'a str,
        content: &'a str,
        expected_sha256: Option<&'a str>,
    ) -> BoxFuture<'a, Result<FsWriteResponse, HostFsError>> {
        let root_str = root.to_string_lossy().into_owned();
        let rel_path = rel_path.to_string();
        let content = content.to_string();
        let expected_sha256 = expected_sha256.map(str::to_string);
        Box::pin(async move {
            let resp = self
                .client
                .request(ControlRequest::FsWriteTextCas {
                    root: root_str,
                    rel_path: rel_path.clone(),
                    content,
                    expected_sha256,
                })
                .await
                .map_err(|err| map_cas_write_error(&self.host_id, &rel_path, err))?;
            match resp {
                ControlResponse::FsWriteTextCas(written) => Ok(written),
                _ => Err(unexpected_response_error("fs_write_text_cas")),
            }
        })
    }

    fn catalog<'a>(
        &'a self,
        root: &'a Path,
        max_entries: Option<usize>,
    ) -> BoxFuture<'a, Result<FsCatalogResponse, HostFsError>> {
        let root_str = root.to_string_lossy().into_owned();
        Box::pin(async move {
            let resp = self
                .client
                .request(ControlRequest::FsCatalog {
                    root: root_str,
                    max_entries,
                })
                .await
                .map_err(|err| map_client_error(&self.host_id, err))?;
            match resp {
                ControlResponse::FsCatalog(cat) => Ok(cat),
                _ => Err(unexpected_response_error("fs_catalog")),
            }
        })
    }
}

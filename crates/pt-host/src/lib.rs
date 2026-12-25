//! Pure-Rust host primitives shared between `pt-core` and remote SSH helpers.
//!
//! Kept free of C/native build dependencies (no `rusqlite`/`libsqlite3-sys`/`cc`)
//! so remote helpers can cross-compile statically to Linux musl targets from macOS.
#![allow(clippy::result_large_err)]

pub mod artifact_policy;
pub mod attachments;
pub mod config_watch;
pub mod file_links;
pub mod helper_client;
pub mod helper_install;
pub mod helper_manifest;
pub mod project_search;
pub mod prompt_history;
pub mod protocol;
pub mod pty;
pub mod remote_fs;
pub mod stream_hub;
pub mod watcher;

pub use artifact_policy::{
    check_allowed, has_credential_component, is_html_artifact_path, normalize_artifact_path,
    resolve_artifact, resolve_artifact_policy, resolve_subasset, session_scratch_root,
    ArtifactPolicy, ArtifactPolicyError, ArtifactResolutionRequest, ResolvedArtifact,
    ResolvedArtifactMeta, SubassetError, MAX_ARTIFACT_BYTES,
};
pub use attachments::{
    prepare_uploads_dir, sanitize_upload_filename, AttachmentUploadError, AttachmentUploadResult,
    LocalAttachmentWriter, BRIDGE_UPLOAD_CHUNK_BYTES, MAX_ATTACHMENT_UPLOAD_BYTES,
    MAX_BRIDGE_UPLOAD_CHUNK_BYTES,
};
pub use config_watch::{
    compute_config_fingerprint, ConfigWatcherHandle, DEFAULT_CONFIG_WATCH_DEBOUNCE,
};
pub use file_links::ResolveTranscriptOptions;
pub use helper_client::{
    HelperClient, HelperClientConfig, HelperClientError, HelperConnectionError, InFlightRequest,
    InboundStream, DEFAULT_HELPER_CONNECT_TIMEOUT, DEFAULT_HELPER_RPC_TIMEOUT,
};
pub use helper_install::{
    format_helper_binary_name, install_remote_helper, install_remote_helper_with_timeouts,
    parse_helper_binary_name, probe_remote_helper, HelperInstallError, HelperInstallTimeouts,
    InstalledHelperBinary, InstalledRemoteHelper, RemoteHelperProbe, REMOTE_HELPER_FILE_PREFIX,
    REMOTE_HELPER_REL_DIR, REMOTE_HELPER_SHORT_HASH_LEN,
};
pub use helper_manifest::{
    target_triple_for_uname, HelperBinaryEntry, HelperManifest, HelperManifestError,
    ResolvedHelperBinary, ALL_HELPER_TARGETS, HELPER_BINARY_NAME, HELPER_MANIFEST_FILE,
};
pub use prompt_history::PromptHistoryStore;
pub use protocol::{
    format_ready_marker, read_frame, read_ready_marker, write_frame, write_ready_marker,
    ControlRequest, ControlResponse, Frame, FrameKind, FrameWriter, HelperEvent, HelperWireError,
    OutboundStreamSender, ProtocolError, WireTerminalAttachResponse, WireTerminalInfo,
    WriteQueueError, BULK_CHUNK_BYTES,
    DEFAULT_STREAM_WINDOW_BYTES, FRAME_HEADER_LEN, HELPER_PROTOCOL_VERSION,
    HELPER_READY_MARKER_PREFIX, MAX_BANNER_BYTES, MAX_FRAME_BYTES, MAX_IN_FLIGHT_REQUESTS,
    STREAM_WINDOW_LOW_WATER,
};
pub use pty::{ArchivedPtyTerminals, PtyError, PtyManager, ScrollbackRing, DEFAULT_SCROLLBACK_BYTES};
pub use remote_fs::RemoteHostFs;
pub use stream_hub::{PushStats, StreamHub, StreamSubscription, DEFAULT_STREAM_CAPACITY};
pub use watcher::{FsWatcherManager, WatcherError};

//! Pure-Rust host primitives shared between `pt-core` and remote SSH helpers.
//!
//! Kept free of C/native build dependencies (no `rusqlite`/`libsqlite3-sys`/`cc`)
//! so remote helpers can cross-compile statically to Linux musl targets from macOS.
#![allow(clippy::result_large_err)]

pub mod artifact_policy;
pub mod config_watch;
pub mod file_links;
pub mod prompt_history;
pub mod pty;
pub mod stream_hub;
pub mod watcher;

pub use artifact_policy::{
    check_allowed, has_credential_component, is_html_artifact_path, normalize_artifact_path,
    resolve_artifact, resolve_subasset, session_scratch_root, ArtifactPolicy, ArtifactPolicyError,
    ArtifactResolutionRequest, ResolvedArtifact, SubassetError, MAX_ARTIFACT_BYTES,
};
pub use config_watch::{ConfigWatcherHandle, DEFAULT_CONFIG_WATCH_DEBOUNCE};
pub use prompt_history::PromptHistoryStore;
pub use pty::{ArchivedPtyTerminals, PtyError, PtyManager};
pub use stream_hub::{PushStats, StreamHub, StreamSubscription, DEFAULT_STREAM_CAPACITY};
pub use watcher::{FsWatcherManager, WatcherError};

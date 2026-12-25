//! Shared Rust core for the Polytoken desktop and headless bridge hosts.
#![allow(clippy::result_large_err)]

pub mod config_watch;
pub(crate) mod core;
pub mod evidence;
pub mod file_links;
pub mod prompt_history;
pub mod pty;
pub mod sandbox;
pub mod search;
pub mod store;
pub mod stream_hub;
mod themes;
pub mod watcher;

pub use config_watch::ConfigWatcherStatus;
pub use core::{
    default_state_dir, CheckForUpdateHandler, Core, CoreOptions, DesktopNotificationRequest,
    GetUpdateStateHandler, InstallUpdateHandler, QuitFallbackChoice, QuitFallbackOutcome,
    QuitProbeStart,
};
pub use pt_bridge::{
    AppMode, BridgeEvent, RpcError, StreamFrame, UpdateStateSnapshot, UpdateStatus,
};
pub use pt_fleet::{maybe_run_env_probe_cli, resolve_polytoken_config_root};
pub use pty::{PtyError, PtyManager};
pub use stream_hub::{PushStats, StreamHub, StreamSubscription, DEFAULT_STREAM_CAPACITY};
pub use watcher::{FsWatcherManager, WatcherError};

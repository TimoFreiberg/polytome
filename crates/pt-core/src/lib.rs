//! Shared Rust core for the Polytoken desktop and headless bridge hosts.
#![allow(clippy::result_large_err)]

pub mod config_watch;
pub(crate) mod core;
pub mod evidence;
pub(crate) mod helper_manager;
pub mod sandbox;
pub mod search;
pub mod store;
mod themes;

pub use core::{
    default_state_dir, CheckForUpdateHandler, Core, CoreOptions, DesktopNotificationRequest,
    GetUpdateStateHandler, InstallUpdateHandler, QuitFallbackChoice, QuitFallbackOutcome,
    QuitProbeStart,
};
pub use pt_bridge::{
    AppMode, BridgeEvent, ConfigWatcherStatus, RpcError, StreamFrame, UpdateStateSnapshot,
    UpdateStatus,
};
pub use pt_fleet::{
    enable_login_shell_path_probe, maybe_run_env_probe_cli, resolve_polytoken_config_root,
};

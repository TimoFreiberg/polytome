//! Shared Rust core for the Polytoken desktop and headless bridge hosts.
#![allow(clippy::result_large_err)]

pub(crate) mod core;
pub mod sandbox;
pub mod store;
mod themes;

pub use core::{Core, CoreOptions};
pub use pt_bridge::{AppMode, BridgeEvent};

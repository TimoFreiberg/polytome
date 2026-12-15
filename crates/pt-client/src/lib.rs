//! Polytoken daemon client and deterministic session projection (`pt-client`).

pub mod client;
pub mod error;
pub mod reducer;
pub mod sse;
pub mod subscriber;
pub mod token;

pub use client::{DaemonClient, Fetched, PluginHttpResponse};
pub use error::ClientError;
pub use reducer::{
    archive_risk_from_activity, now_ms, parse_rfc3339_ms, parse_uuid_v7_ms,
    project_subagent_history,
    scan_scratch_artifacts, BaselineInput, SessionMetadata, SessionReducer,
};
pub use sse::{DaemonEventStream, SyncEventStream, WireFrame};
pub use subscriber::{
    start_subscription, SessionSubscriber, SessionSubscriberConfig, SessionSubscription,
};
pub use token::ZeroizingToken;

//! Local and SSH Polytoken session fleet management (`pt-fleet`).

pub mod error;
pub mod fleet;
pub mod jj;
pub mod local;
pub mod ssh;

pub use error::FleetError;
pub use fleet::FleetManager;
pub use jj::{get_jj_diff, get_jj_diff_remote, parse_git_unified_diff};
pub use local::{
    parse_credential_json, read_credential_token, DiscoveredSession, LocalHostProvider,
    ParsedSessionFile, SessionRecord, DEFAULT_POLYTOKEN_BIN,
};
pub use ssh::{
    BoxFuture, LocalTunnel, MockRemoteSession, MockSshRunner, SshDiscoveredSession, SshHostProvider,
    SshOutput, SshRunner, SystemSshRunner, TunnelStream,
};

//! Local and SSH Polytoken session fleet management (`pt-fleet`).

pub mod archive;
pub mod env;
pub mod error;
pub mod fleet;
pub mod host_fs;
pub mod jj;
pub mod local;
pub mod ssh;

pub use archive::{
    execute_archive_decision, inspect_local_daemon_presence, job_is_active, plural, process_alive,
    query_live_archive_risk, tcp_port_accepting, terminate_and_verify_daemon, ArchiveDecision,
    HostDaemonPresence,
};
pub use env::{
    apply_augmented_path, augmented_path_os, expand_tilde_local, home_dir, resolve_executable,
    REMOTE_PATH_EXPORT_PREFIX,
};
pub use error::FleetError;
pub use fleet::FleetManager;
pub use host_fs::{
    host_fs_for_host, sha256_hex, HostFs, HostFsError, LocalHostFs, RemoteHostFs,
    DEFAULT_MAX_CATALOG_ENTRIES, DEFAULT_MAX_IMAGE_BYTES, DEFAULT_MAX_TEXT_BYTES,
};
pub use jj::{
    build_remote_jj_command, get_jj_diff, get_jj_diff_remote, jj_file_lines, jj_file_lines_remote,
    parse_git_unified_diff, resolve_local_jj_workspace, resolve_remote_jj_workspace,
    validate_workspace_name, MAX_JJ_FILE_LINES_PER_REQUEST,
};
pub use local::{
    parse_credential_json, read_credential_token, DiscoveredSession, LocalHostProvider,
    ParsedSessionFile, SessionRecord, DEFAULT_POLYTOKEN_BIN,
};
pub use ssh::{
    BoxFuture, LocalTunnel, MockRemoteSession, MockSshRunner, SshDiscoveredSession, SshHostProvider,
    SshOutput, SshRunner, SystemSshRunner, TunnelStream,
};

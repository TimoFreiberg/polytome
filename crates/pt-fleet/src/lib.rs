//! Local and SSH Polytoken session fleet management (`pt-fleet`).

pub mod archive;
pub mod config_root;
pub mod env;
pub mod error;
pub mod fleet;
pub mod host_fs;
mod git;
pub mod jj;
pub mod vcs;
pub mod local;
pub mod shell_env;
pub mod ssh;

pub use archive::{
    execute_archive_decision, inspect_local_daemon_presence, job_is_active, plural, process_alive,
    query_live_archive_risk, tcp_port_accepting, terminate_and_verify_daemon, ArchiveDecision,
    HostDaemonPresence,
};
pub use config_root::{
    resolve_polytoken_config_root, resolve_polytoken_config_root_with_env, AmbientConfigEnv,
    ResolvedPolytokenConfig,
};
pub use env::{
    apply_augmented_path, augmented_path_os, enable_login_shell_path_probe, expand_tilde_local,
    home_dir, resolve_executable, REMOTE_PATH_EXPORT_PREFIX,
};
pub use error::FleetError;
pub use fleet::FleetManager;
pub use host_fs::{
    host_fs_for_host, sha256_hex, HostFs, HostFsError, LocalHostFs, RemoteHostFs,
    DEFAULT_MAX_CATALOG_ENTRIES, DEFAULT_MAX_IMAGE_BYTES, DEFAULT_MAX_TEXT_BYTES,
};
pub use jj::{
    build_remote_jj_command,
    parse_git_unified_diff, resolve_local_jj_workspace, resolve_remote_jj_workspace,
    validate_workspace_name,
};
pub use vcs::{
    get_vcs_diff, get_vcs_diff_in_workspace, get_vcs_status, get_vcs_status_in_workspace,
    list_vcs_workspaces, resolve_vcs_workspace, vcs_file_lines, vcs_file_lines_in_workspace,
    MAX_VCS_FILE_LINES_PER_REQUEST,
};
pub use local::{
    parse_credential_json, publish_unique_export_file, read_credential_token,
    sanitize_export_host_dir, DiscoveredSession, ExportSessionFormat, LocalHostProvider,
    ParsedSessionFile, SessionRecord, DEFAULT_POLYTOKEN_BIN,
};
pub use shell_env::{
    build_shell_probe_args, classify_shell, discover_config_env_requirements_from_file,
    discover_config_env_requirements_from_str, is_blocked_env_name, is_valid_env_name,
    maybe_run_env_probe_cli, parse_framed_probe_output, resolve_missing_polytoken_child_env,
    run_env_probe_cli, run_env_probe_cli_with_lookup, verify_trusted_user_config_file,
    DiscoveredEnvRequirements, ShellEnvOptions, ShellKind, DEFAULT_MAX_SHELL_PROBE_OUTPUT_BYTES,
    DEFAULT_SHELL_PROBE_TIMEOUT, ENV_PROBE_ARG,
};
pub use ssh::{
    BoxFuture, LocalTunnel, MockRemoteSession, MockSshRunner, SshDiscoveredSession, SshExecReader,
    SshExecStderr, SshExecStream, SshExecWriter, SshHostProvider, SshOutput, SshResumedSession,
    SshRunner, SystemSshRunner, TunnelStream,
};

fn is_valid_output_token_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '-' || ch == '_'
}

/// Strictly parse a `key=value` token or `key: value` line from Polytoken CLI output.
///
/// Requires an exact key at a field boundary (never a suffix such as `parent_session_id`),
/// an explicit `=` or `:` delimiter, and a single non-empty token of `[A-Za-z0-9_-]+`.
pub(crate) fn extract_output_field(text: &str, key: &str) -> Option<String> {
    if key.is_empty() {
        return None;
    }
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        // Check `key: value` line format (entire trimmed remainder must be one valid token).
        if let Some(rest) = line.strip_prefix(key).and_then(|r| r.strip_prefix(':')) {
            let value = rest.trim();
            if !value.is_empty() && value.chars().all(is_valid_output_token_char) {
                return Some(value.to_string());
            }
            continue;
        }
        // Check whitespace-delimited `key=value` tokens (e.g. `session_id=abc port=4000`).
        for token in line.split_whitespace() {
            if let Some(value) = token.strip_prefix(key).and_then(|r| r.strip_prefix('=')) {
                if !value.is_empty() && value.chars().all(is_valid_output_token_char) {
                    return Some(value.to_string());
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::extract_output_field;

    #[test]
    fn extract_output_field_parses_valid_formats() {
        assert_eq!(
            extract_output_field("session_id=000001-abc port=4000\n", "session_id"),
            Some("000001-abc".to_string())
        );
        assert_eq!(
            extract_output_field("port=4000 session_id=sess_99\n", "session_id"),
            Some("sess_99".to_string())
        );
        assert_eq!(
            extract_output_field("  session_id: sess-42  \n", "session_id"),
            Some("sess-42".to_string())
        );
        assert_eq!(
            extract_output_field("info: starting\nsession_id=live-1\n", "session_id"),
            Some("live-1".to_string())
        );
    }

    #[test]
    fn extract_output_field_rejects_unrelated_or_malformed_lines() {
        assert_eq!(
            extract_output_field("parent_session_id=existing\n", "session_id"),
            None
        );
        assert_eq!(
            extract_output_field("my-session_id=existing\n", "session_id"),
            None
        );
        assert_eq!(
            extract_output_field("session_id missing\n", "session_id"),
            None
        );
        assert_eq!(extract_output_field("session_id=\n", "session_id"), None);
        assert_eq!(
            extract_output_field("session_id=   \n", "session_id"),
            None
        );
        assert_eq!(
            extract_output_field("session_id= port=4000\n", "session_id"),
            None
        );
        assert_eq!(
            extract_output_field("session_id:   \n", "session_id"),
            None
        );
        assert_eq!(
            extract_output_field("session_id: two words\n", "session_id"),
            None
        );
        assert_eq!(
            extract_output_field("session_id=../escape\n", "session_id"),
            None
        );
        assert_eq!(
            extract_output_field("parent_session_id: existing\n", "session_id"),
            None
        );
    }
}

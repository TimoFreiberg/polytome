//! Fleet-layer error type. Messages never contain bearer tokens.

#[derive(Debug, thiserror::Error)]
pub enum FleetError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("client error: {0}")]
    Client(#[from] pt_client::ClientError),
    #[error("command failed: {command}: status={status:?}: {stderr}")]
    CommandFailed {
        command: String,
        status: Option<i32>,
        stderr: String,
    },
    #[error("invalid argument: {0}")]
    InvalidArgument(String),
    #[error("unknown session: {0}")]
    UnknownSession(String),
    #[error("unknown archive token: {0}")]
    UnknownArchiveToken(String),
    #[error("credential error: {path}: {reason}")]
    Credential { path: String, reason: String },
    #[error("timeout: {0}")]
    Timeout(String),
    #[error("spawn failed: {0}")]
    Spawn(String),
    #[error("ssh error: {0}")]
    Ssh(String),
    #[error("missing required Polytoken config environment variable(s): {missing_list}. {remediation}", missing_list = missing.join(", "))]
    MissingConfigEnv {
        missing: Vec<String>,
        remediation: String,
    },
    #[error("environment resolution error: {0}")]
    ShellEnv(String),
    #[error("diff output exceeds size limit ({bytes} bytes > {limit_bytes} bytes)")]
    DiffTooLarge { bytes: usize, limit_bytes: usize },
}

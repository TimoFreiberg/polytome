//! Client-facing error taxonomy. Error messages never include bearer secrets.

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ClientError {
    #[error("authorization failed: {0}")]
    Unauthorized(String),
    #[error("daemon resync required: {reason}")]
    ResyncRequired { reason: String },
    #[error("operation conflict (HTTP {status}): {code}: {message}")]
    OperationConflict {
        status: u16,
        code: String,
        message: String,
    },
    #[error("daemon HTTP {status}: {code}: {message}")]
    Http {
        status: u16,
        code: String,
        message: String,
    },
    #[error("transport error: {0}")]
    Transport(String),
    #[error("wire decode error: {0}")]
    Decode(String),
}

impl ClientError {
    pub fn status(&self) -> Option<u16> {
        match self {
            Self::OperationConflict { status, .. } | Self::Http { status, .. } => Some(*status),
            _ => None,
        }
    }

    pub fn is_operation_conflict(&self) -> bool {
        matches!(
            self,
            Self::OperationConflict {
                code,
                ..
            } if code == "operation_expired" || code == "operation_payload_conflict"
        )
    }

    pub fn is_operation_expired(&self) -> bool {
        matches!(
            self,
            Self::OperationConflict { code, .. } if code == "operation_expired"
        )
    }
}

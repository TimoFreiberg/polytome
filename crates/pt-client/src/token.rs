//! Bearer tokens kept out of logs and wiped from memory when dropped.

use std::fmt;
use std::sync::atomic::{compiler_fence, Ordering};

/// A bearer secret that renders as `<redacted>` in `Debug`/`Display` output and
/// overwrites its backing bytes with zeroes when dropped.
#[derive(Clone, PartialEq, Eq)]
pub struct ZeroizingToken(String);

impl ZeroizingToken {
    pub fn new(token: impl Into<String>) -> Self {
        Self(token.into())
    }

    /// Borrow the secret for constructing an Authorization header.
    pub fn expose(&self) -> &str {
        &self.0
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl From<String> for ZeroizingToken {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for ZeroizingToken {
    fn from(value: &str) -> Self {
        Self(value.to_string())
    }
}

impl fmt::Debug for ZeroizingToken {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("<redacted>")
    }
}

impl fmt::Display for ZeroizingToken {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("<redacted>")
    }
}

impl Drop for ZeroizingToken {
    fn drop(&mut self) {
        // SAFETY: every byte becomes 0, which is valid UTF-8, and the string is
        // immediately cleared so no invalid content can be observed.
        unsafe {
            let bytes = self.0.as_bytes_mut();
            for byte in bytes.iter_mut() {
                std::ptr::write_volatile(byte, 0);
            }
        }
        compiler_fence(Ordering::SeqCst);
        self.0.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::ZeroizingToken;

    #[test]
    fn debug_display_are_redacted() {
        let token = ZeroizingToken::new("super-secret-token-value");
        assert_eq!(format!("{token:?}"), "<redacted>");
        assert_eq!(format!("{token}"), "<redacted>");
        assert!(!format!("{token:?} {token}").contains("super-secret"));
        assert_eq!(token.expose(), "super-secret-token-value");
    }
}

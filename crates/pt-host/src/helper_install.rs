//! Agentless remote probe and atomic installation for `pt-ssh-helper`.
//!
//! Flow:
//! 1. Probe `uname -s`, `uname -m`, `$HOME`, and existing `~/.local/lib/polytome/pt-ssh-helper-*`.
//! 2. Resolve and verify the matching bundled binary from `HelperManifest`.
//! 3. Create `~/.local/lib/polytome/` (`0700`) and stream binary bytes over
//!    [`SshRunner::spawn_exec_stream`] using a wait-for-ready-marker handshake into a unique temp file.
//! 4. Verify exact byte size and SHA-256 (via `sha256sum` or `shasum -a 256` when present)
//!    and `chmod 0700` the staged temp file.
//! 5. Run a bounded `exec <tmp_path> --stdio` handshake verifying `PT-SSH-HELPER-READY v<protocol>`
//!    before publishing.
//! 6. Atomically rename (`mv -f`) the validated temp file to `pt-ssh-helper-<protocol>-<short-hash>`.
//! 7. Prune older confirmed helper binaries while keeping the previous one.

use std::path::Path;
use std::time::Duration;

use pt_bridge::SshHelperStatus;
use pt_fleet::{FleetError, SshRunner};
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader};
use uuid::Uuid;

use crate::helper_manifest::{
    target_triple_for_uname, HelperManifest, HelperManifestError, ResolvedHelperBinary,
};
use crate::protocol::{
    read_ready_marker, ProtocolError, HELPER_PROTOCOL_VERSION, MAX_BANNER_BYTES,
};

/// Relative directory under remote `$HOME` where helper binaries are installed.
pub const REMOTE_HELPER_REL_DIR: &str = ".local/lib/polytome";

/// Filename prefix for installed helper binaries.
pub const REMOTE_HELPER_FILE_PREFIX: &str = "pt-ssh-helper-";

/// Length of the hex SHA-256 prefix embedded in the installed helper filename.
pub const REMOTE_HELPER_SHORT_HASH_LEN: usize = 12;

const PROBE_BEGIN_MARKER: &str = "__PT_HELPER_PROBE_BEGIN__";
const PROBE_END_MARKER: &str = "__PT_HELPER_PROBE_END__";
const UPLOAD_READY_MARKER: &str = "PT-SSH-UPLOAD-READY";
const UPLOAD_OK_PREFIX: &str = "PT-SSH-UPLOAD-OK";
const UPLOAD_ERR_PREFIX: &str = "PT-SSH-UPLOAD-ERR ";
const UPLOAD_CHUNK_BYTES: usize = 64 * 1024;
const MAX_UPLOAD_RESPONSE_BYTES: usize = 16 * 1024;

/// A previously installed helper binary discovered under `~/.local/lib/polytome/`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledHelperBinary {
    pub path: String,
    pub protocol_version: u32,
    pub short_hash: String,
}

/// Result of an agentless probe on a remote SSH host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteHelperProbe {
    pub uname_s: String,
    pub uname_m: String,
    pub home_dir: String,
    pub target: Option<String>,
    pub installed_binaries: Vec<InstalledHelperBinary>,
    pub status: SshHelperStatus,
}

/// Explicit timeout bounds for each phase of remote helper probing and installation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HelperInstallTimeouts {
    pub probe: Duration,
    pub upload: Duration,
    pub handshake: Duration,
    pub publish: Duration,
    pub cleanup: Duration,
}

impl Default for HelperInstallTimeouts {
    fn default() -> Self {
        Self {
            probe: Duration::from_secs(5),
            upload: Duration::from_secs(60),
            handshake: Duration::from_secs(10),
            publish: Duration::from_secs(10),
            cleanup: Duration::from_secs(5),
        }
    }
}

fn format_timeout_duration(duration: Duration) -> String {
    if duration.as_secs() >= 1 && duration.subsec_millis() == 0 {
        format!("{}s", duration.as_secs())
    } else {
        format!("{}ms", duration.as_millis())
    }
}

/// Result of a successful atomic install + handshake on a remote SSH host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledRemoteHelper {
    pub protocol_version: u32,
    pub binary_path: String,
    pub target: String,
    pub sha256_verified: bool,
}

/// Distinct, actionable errors surfaced during remote helper probe and installation.
#[derive(Debug, Error)]
pub enum HelperInstallError {
    #[error(
        "remote system {uname_s} {uname_m} is not supported by bundled SSH helpers (supported: Linux x86_64/aarch64, macOS arm64/x86_64)"
    )]
    UnsupportedTarget { uname_s: String, uname_m: String },

    #[error("this build has no bundled SSH helper for {target}: {detail}")]
    MissingBundledHelper {
        target: String,
        available: Vec<String>,
        detail: String,
    },

    #[error("remote home directory is not writable ({path}): {detail}")]
    UnwritableHome { path: String, detail: String },

    #[error(
        "remote home directory does not allow executing binaries ({path}; check noexec mount or permissions): {detail}"
    )]
    NoExecHome { path: String, detail: String },

    #[error("remote host has no space left on device: {detail}")]
    DiskFull { detail: String },

    #[error(
        "uploaded helper checksum mismatch: expected {expected}, remote reported {actual}"
    )]
    ChecksumMismatch { expected: String, actual: String },

    #[error(
        "uploaded helper was truncated: expected {expected} bytes, remote received {actual} bytes"
    )]
    TruncatedUpload { expected: u64, actual: u64 },

    #[error("helper protocol version mismatch: expected v{expected}, got v{actual}")]
    ProtocolMismatch { expected: u32, actual: u32 },

    #[error("remote probe failed: {detail}")]
    ProbeFailed { detail: String },

    #[error("helper upload failed: {detail}")]
    UploadFailed { detail: String },

    #[error("helper handshake failed: {detail}")]
    HandshakeFailed { detail: String },

    #[error("bundled helper manifest error: {0}")]
    Manifest(#[from] HelperManifestError),

    #[error("SSH transport error: {0}")]
    Ssh(#[from] FleetError),

    #[error("local I/O error: {0}")]
    Io(#[from] std::io::Error),
}

impl HelperInstallError {
    /// Stable machine-readable error code for bridge RPC responses.
    pub fn error_code(&self) -> &'static str {
        match self {
            Self::UnsupportedTarget { .. } => "unsupported_target",
            Self::MissingBundledHelper { .. } => "missing_bundled_helper",
            Self::UnwritableHome { .. } => "unwritable_home",
            Self::NoExecHome { .. } => "noexec_home",
            Self::DiskFull { .. } => "disk_full",
            Self::ChecksumMismatch { .. } => "checksum_mismatch",
            Self::TruncatedUpload { .. } => "truncated_upload",
            Self::ProtocolMismatch { .. } => "protocol_mismatch",
            Self::ProbeFailed { .. } => "ssh_helper_probe_failed",
            Self::UploadFailed { .. } => "ssh_helper_upload_failed",
            Self::HandshakeFailed { .. } => "ssh_helper_handshake_failed",
            Self::Manifest(_) => "ssh_helper_manifest_error",
            Self::Ssh(_) => "ssh_error",
            Self::Io(_) => "io_error",
        }
    }
}

/// Format the hash-named remote binary filename: `pt-ssh-helper-<protocol>-<short-hash>`.
pub fn format_helper_binary_name(protocol_version: u32, sha256: &str) -> String {
    let short_len = sha256.len().min(REMOTE_HELPER_SHORT_HASH_LEN);
    format!(
        "{REMOTE_HELPER_FILE_PREFIX}{protocol_version}-{}",
        &sha256[..short_len]
    )
}

/// Parse `pt-ssh-helper-<protocol>-<short-hash>` into `(protocol_version, short-hash)`.
/// Temporary files (containing `.tmp.`) and malformed names return `None`.
pub fn parse_helper_binary_name(filename: &str) -> Option<(u32, String)> {
    if filename.contains(".tmp.") {
        return None;
    }
    let rest = filename.strip_prefix(REMOTE_HELPER_FILE_PREFIX)?;
    let (proto_str, hash_str) = rest.split_once('-')?;
    if proto_str.is_empty() || !proto_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let protocol_version = proto_str.parse::<u32>().ok()?;
    if hash_str.is_empty() || !hash_str.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some((protocol_version, hash_str.to_string()))
}

fn shell_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

fn contains_disk_full(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("no space left on device")
        || lower.contains("enospc")
        || lower.contains("disk quota exceeded")
}

fn contains_noexec_or_permission_denied(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("permission denied")
        || lower.contains("operation not permitted")
        || lower.contains("noexec")
        || lower.contains("cannot execute")
        || lower.contains("eacces")
}

fn build_probe_script() -> String {
    format!(
        concat!(
            "printf '{begin}\\n'\n",
            "printf 'UNAME_S=%s\\n' \"$(uname -s 2>/dev/null || true)\"\n",
            "printf 'UNAME_M=%s\\n' \"$(uname -m 2>/dev/null || true)\"\n",
            "printf 'HOME=%s\\n' \"${{HOME:-}}\"\n",
            "dir=\"${{HOME:-}}/{rel_dir}\"\n",
            "if [ -d \"$dir\" ]; then\n",
            "  for f in \"$dir\"/{prefix}*; do\n",
            "    [ -f \"$f\" ] || continue\n",
            "    base=$(basename \"$f\")\n",
            "    case \"$base\" in\n",
            "      *.tmp.*) continue ;;\n",
            "    esac\n",
            "    printf 'BIN=%s\\n' \"$f\"\n",
            "  done\n",
            "fi\n",
            "printf '{end}\\n'\n",
        ),
        begin = PROBE_BEGIN_MARKER,
        end = PROBE_END_MARKER,
        rel_dir = REMOTE_HELPER_REL_DIR,
        prefix = REMOTE_HELPER_FILE_PREFIX,
    )
}

/// Probe a remote SSH host agentlessly for OS/arch, `$HOME`, and installed helper binaries.
pub async fn probe_remote_helper(
    ssh: &dyn SshRunner,
    alias: &str,
) -> Result<RemoteHelperProbe, HelperInstallError> {
    let script = build_probe_script();
    let out = ssh.run_command(alias, &script).await?;
    if out.status != Some(0) {
        let detail = if !out.stderr.trim().is_empty() {
            out.stderr.trim().to_string()
        } else {
            format!("remote probe exited with status {:?}", out.status)
        };
        return Err(HelperInstallError::ProbeFailed { detail });
    }

    let mut in_block = false;
    let mut saw_end = false;
    let mut uname_s = String::new();
    let mut uname_m = String::new();
    let mut home_dir = String::new();
    let mut installed_binaries = Vec::new();

    for raw_line in out.stdout.lines() {
        let line = raw_line.trim_end_matches('\r');
        if !in_block {
            if line == PROBE_BEGIN_MARKER {
                in_block = true;
            }
            continue;
        }
        if line == PROBE_END_MARKER {
            saw_end = true;
            break;
        }
        if let Some(v) = line.strip_prefix("UNAME_S=") {
            uname_s = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("UNAME_M=") {
            uname_m = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("HOME=") {
            home_dir = v.trim().to_string();
        } else if let Some(path) = line.strip_prefix("BIN=") {
            let trimmed = path.trim();
            if let Some(base) = trimmed.rsplit('/').next() {
                if let Some((protocol_version, short_hash)) = parse_helper_binary_name(base) {
                    installed_binaries.push(InstalledHelperBinary {
                        path: trimmed.to_string(),
                        protocol_version,
                        short_hash,
                    });
                }
            }
        }
    }

    if !in_block || !saw_end {
        return Err(HelperInstallError::ProbeFailed {
            detail: "remote probe output did not contain expected markers".to_string(),
        });
    }

    let target = target_triple_for_uname(&uname_s, &uname_m).map(str::to_string);
    let status = classify_probe_status(&installed_binaries);

    Ok(RemoteHelperProbe {
        uname_s,
        uname_m,
        home_dir,
        target,
        installed_binaries,
        status,
    })
}

fn classify_probe_status(installed: &[InstalledHelperBinary]) -> SshHelperStatus {
    if let Some(matching) = installed
        .iter()
        .find(|bin| bin.protocol_version == HELPER_PROTOCOL_VERSION)
    {
        return SshHelperStatus::Ready {
            protocol_version: matching.protocol_version,
            binary_path: matching.path.clone(),
        };
    }
    if let Some(latest_other) = installed.iter().max_by_key(|bin| bin.protocol_version) {
        return SshHelperStatus::Outdated {
            remote_protocol: latest_other.protocol_version,
            required_protocol: HELPER_PROTOCOL_VERSION,
        };
    }
    SshHelperStatus::Missing
}

fn resolve_bundled_helper(
    helper_dir: Option<&Path>,
    target: &str,
) -> Result<ResolvedHelperBinary, HelperInstallError> {
    let Some(dir) = helper_dir else {
        return Err(HelperInstallError::MissingBundledHelper {
            target: target.to_string(),
            available: Vec::new(),
            detail: "this build does not include bundled SSH helpers".to_string(),
        });
    };

    let manifest = match HelperManifest::load_from_dir(dir) {
        Ok(manifest) => manifest,
        Err(HelperManifestError::Io { source, .. })
            if source.kind() == std::io::ErrorKind::NotFound =>
        {
            return Err(HelperInstallError::MissingBundledHelper {
                target: target.to_string(),
                available: Vec::new(),
                detail: format!(
                    "no helper manifest found in {} (this build may omit SSH helpers)",
                    dir.display()
                ),
            });
        }
        Err(err) => return Err(HelperInstallError::Manifest(err)),
    };

    match manifest.resolve_and_verify(dir, target) {
        Ok(resolved) => Ok(resolved),
        Err(HelperManifestError::TargetNotFound { target, available }) => {
            let detail = if available.is_empty() {
                "this build contains no bundled helper targets".to_string()
            } else {
                format!(
                    "available targets in this build: {}",
                    available.join(", ")
                )
            };
            Err(HelperInstallError::MissingBundledHelper {
                target,
                available,
                detail,
            })
        }
        Err(HelperManifestError::MissingBinary { target, path }) => {
            Err(HelperInstallError::MissingBundledHelper {
                target,
                available: manifest.available_targets(),
                detail: format!("bundled helper binary missing at {}", path.display()),
            })
        }
        Err(err) => Err(HelperInstallError::Manifest(err)),
    }
}

/// Build a single-line `exec /bin/sh -c '...'` command for staging the helper binary.
///
/// Using `exec /bin/sh -c` ensures the outer `/bin/sh -s` shell is replaced before
/// `PT-SSH-UPLOAD-READY` is emitted, so read-ahead shells cannot swallow early binary bytes.
/// The binary is staged at `tmp_path` with mode `0700` and is NOT published to its final name
/// until a handshake against `tmp_path` succeeds.
fn build_stage_upload_script(
    remote_dir: &str,
    tmp_path: &str,
    expected_size: u64,
    expected_sha256: &str,
) -> String {
    let inner = format!(
        concat!(
            "dir={dir}; tmp={tmp}; exp_size={exp_size}; exp_sha={exp_sha}; ",
            "if ! mkdir -p \"$dir\" || ! chmod 0700 \"$dir\"; then ",
            "printf '{err}UNWRITABLE_HOME mkdir_failed\\n'; exit 1; fi; ",
            "if ! : > \"$tmp\"; then ",
            "rm -f -- \"$tmp\" 2>/dev/null || true; ",
            "printf '{err}UNWRITABLE_HOME create_tmp_failed\\n'; exit 1; fi; ",
            "printf '{ready}\\n'; ",
            "if ! cat > \"$tmp\"; then ",
            "rm -f -- \"$tmp\" 2>/dev/null || true; ",
            "printf '{err}CAT_FAILED\\n'; exit 1; fi; ",
            "actual_size=$(wc -c < \"$tmp\" | tr -d '[:space:]'); ",
            "if [ \"$actual_size\" != \"$exp_size\" ]; then ",
            "rm -f -- \"$tmp\" 2>/dev/null || true; ",
            "printf '{err}TRUNCATED_UPLOAD actual=%s expected=%s\\n' \"$actual_size\" \"$exp_size\"; exit 1; fi; ",
            "sha_verified=no; actual_sha=''; ",
            "if command -v sha256sum >/dev/null 2>&1; then ",
            "actual_sha=$(sha256sum \"$tmp\" | awk '{{print $1}}'); sha_verified=yes; ",
            "elif command -v shasum >/dev/null 2>&1; then ",
            "actual_sha=$(shasum -a 256 \"$tmp\" | awk '{{print $1}}'); sha_verified=yes; fi; ",
            "if [ \"$sha_verified\" = 'yes' ] && [ \"$actual_sha\" != \"$exp_sha\" ]; then ",
            "rm -f -- \"$tmp\" 2>/dev/null || true; ",
            "printf '{err}CHECKSUM_MISMATCH actual=%s expected=%s\\n' \"$actual_sha\" \"$exp_sha\"; exit 1; fi; ",
            "if ! chmod 0700 \"$tmp\"; then ",
            "rm -f -- \"$tmp\" 2>/dev/null || true; ",
            "printf '{err}CHMOD_FAILED\\n'; exit 1; fi; ",
            "printf '{ok} sha_verified=%s\\n' \"$sha_verified\""
        ),
        dir = shell_quote(remote_dir),
        tmp = shell_quote(tmp_path),
        exp_size = expected_size,
        exp_sha = shell_quote(expected_sha256),
        ready = UPLOAD_READY_MARKER,
        ok = UPLOAD_OK_PREFIX,
        err = UPLOAD_ERR_PREFIX,
    );
    format!("exec /bin/sh -c {}", shell_quote(&inner))
}

fn build_publish_script(tmp_path: &str, final_path: &str) -> String {
    format!(
        "tmp={tmp}; final={final_p}; if ! mv -f -- \"$tmp\" \"$final\"; then rm -f -- \"$tmp\" 2>/dev/null || true; exit 1; fi",
        tmp = shell_quote(tmp_path),
        final_p = shell_quote(final_path),
    )
}

fn build_cleanup_tmp_script(tmp_path: &str) -> String {
    format!("rm -f -- {} 2>/dev/null || true", shell_quote(tmp_path))
}

fn build_prune_script(remote_dir: &str, keep_filename: &str) -> String {
    format!(
        concat!(
            "dir={dir}; keep={keep}; ",
            "cd \"$dir\" 2>/dev/null || exit 0; ",
            "set --; ",
            "for f in {prefix}*; do ",
            "  [ ! -L \"$f\" ] && [ -f \"$f\" ] || continue; ",
            "  [ \"$f\" = \"$keep\" ] && continue; ",
            "  case \"$f\" in ",
            "    {prefix}[0-9]*-[0-9a-fA-F]*) ",
            "      rest=${{f#{prefix}}}; ",
            "      proto=${{rest%%-*}}; ",
            "      hash=${{rest#*-}}; ",
            "      case \"$proto\" in ''|*[!0-9]*) continue ;; esac; ",
            "      case \"$hash\" in ''|*[!0-9a-fA-F]*) continue ;; esac; ",
            "      set -- \"$@\" \"$f\" ",
            "      ;; ",
            "  esac; ",
            "done; ",
            "[ \"$#\" -gt 1 ] || exit 0; ",
            "kept_prev=0; ",
            "ls -1t -- \"$@\" 2>/dev/null | while IFS= read -r name; do ",
            "  [ -n \"$name\" ] || continue; ",
            "  if [ \"$kept_prev\" -lt 1 ]; then ",
            "    kept_prev=$((kept_prev + 1)); ",
            "    continue; ",
            "  fi; ",
            "  rm -f -- \"$name\" 2>/dev/null || true; ",
            "done"
        ),
        dir = shell_quote(remote_dir),
        keep = shell_quote(keep_filename),
        prefix = REMOTE_HELPER_FILE_PREFIX,
    )
}

async fn wait_for_upload_ready<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
) -> Result<(), (Option<String>, String)> {
    let mut total_read = 0usize;
    let mut preview = String::new();
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = match reader.read_until(b'\n', &mut line).await {
            Ok(n) => n,
            Err(err) => return Err((None, format!("read error waiting for ready marker: {err}"))),
        };
        if n == 0 {
            return Err((None, preview));
        }
        total_read += n;
        let text = String::from_utf8_lossy(&line);
        let trimmed = text.trim_end_matches(['\r', '\n']);
        if trimmed == UPLOAD_READY_MARKER {
            return Ok(());
        }
        if let Some(err_payload) = trimmed.strip_prefix(UPLOAD_ERR_PREFIX) {
            return Err((Some(err_payload.to_string()), preview));
        }
        if preview.len() < 512 {
            preview.push_str(trimmed);
            preview.push('\n');
        }
        if total_read > MAX_BANNER_BYTES {
            return Err((
                None,
                format!("upload ready marker not seen within {MAX_BANNER_BYTES} bytes"),
            ));
        }
    }
}

async fn read_upload_outcome<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
) -> Result<(Option<String>, Option<String>), std::io::Error> {
    let mut total = 0usize;
    let mut line = Vec::new();
    let mut ok_line = None;
    let mut err_line = None;
    loop {
        line.clear();
        let n = reader.read_until(b'\n', &mut line).await?;
        if n == 0 {
            break;
        }
        total += n;
        let text = String::from_utf8_lossy(&line);
        let trimmed = text.trim_end_matches(['\r', '\n']);
        if trimmed.starts_with(UPLOAD_OK_PREFIX) {
            ok_line = Some(trimmed.to_string());
        } else if let Some(rest) = trimmed.strip_prefix(UPLOAD_ERR_PREFIX) {
            if err_line.is_none() {
                err_line = Some(rest.to_string());
            }
        }
        if total > MAX_UPLOAD_RESPONSE_BYTES {
            break;
        }
    }
    Ok((ok_line, err_line))
}

fn parse_kv<'a>(payload: &'a str, key: &str) -> Option<&'a str> {
    payload
        .split_whitespace()
        .find_map(|tok| tok.strip_prefix(&format!("{key}=")))
}

fn classify_upload_error(
    err_payload: Option<&str>,
    stderr: &str,
    remote_dir: &str,
    expected_size: u64,
    expected_sha256: &str,
    fallback_detail: &str,
) -> HelperInstallError {
    let stderr_trimmed = stderr.trim();
    if contains_disk_full(stderr_trimmed)
        || err_payload.is_some_and(contains_disk_full)
        || contains_disk_full(fallback_detail)
    {
        let detail = if !stderr_trimmed.is_empty() {
            stderr_trimmed.to_string()
        } else {
            fallback_detail.to_string()
        };
        return HelperInstallError::DiskFull { detail };
    }

    if let Some(payload) = err_payload {
        if payload.starts_with("UNWRITABLE_HOME") {
            let detail = if !stderr_trimmed.is_empty() {
                stderr_trimmed.to_string()
            } else {
                payload.to_string()
            };
            return HelperInstallError::UnwritableHome {
                path: remote_dir.to_string(),
                detail,
            };
        }
        if payload.starts_with("TRUNCATED_UPLOAD") {
            let actual = parse_kv(payload, "actual")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            let expected = parse_kv(payload, "expected")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(expected_size);
            return HelperInstallError::TruncatedUpload { expected, actual };
        }
        if payload.starts_with("CHECKSUM_MISMATCH") {
            let actual = parse_kv(payload, "actual").unwrap_or("unknown").to_string();
            let expected = parse_kv(payload, "expected")
                .unwrap_or(expected_sha256)
                .to_string();
            return HelperInstallError::ChecksumMismatch { expected, actual };
        }
        if payload.starts_with("RENAME_FAILED")
            || payload.starts_with("CHMOD_FAILED")
            || payload.starts_with("CAT_FAILED")
        {
            if contains_noexec_or_permission_denied(stderr_trimmed) {
                return HelperInstallError::UnwritableHome {
                    path: remote_dir.to_string(),
                    detail: stderr_trimmed.to_string(),
                };
            }
            let detail = if !stderr_trimmed.is_empty() {
                format!("{payload}: {stderr_trimmed}")
            } else {
                payload.to_string()
            };
            return HelperInstallError::UploadFailed { detail };
        }
    }

    let detail = if !stderr_trimmed.is_empty() {
        stderr_trimmed.to_string()
    } else if !fallback_detail.is_empty() {
        fallback_detail.to_string()
    } else {
        "remote helper upload ended unexpectedly".to_string()
    };
    HelperInstallError::UploadFailed { detail }
}

async fn cleanup_remote_temp(
    ssh: &dyn SshRunner,
    alias: &str,
    tmp_path: &str,
    timeout: Duration,
) {
    let script = build_cleanup_tmp_script(tmp_path);
    let _ = tokio::time::timeout(timeout, ssh.run_command(alias, &script)).await;
}

/// Probe a remote SSH host, stage and validate the matching bundled `pt-ssh-helper`
/// with a real handshake, atomically publish it, and prune older helper binaries.
pub async fn install_remote_helper(
    ssh: &dyn SshRunner,
    alias: &str,
    helper_dir: Option<&Path>,
) -> Result<InstalledRemoteHelper, HelperInstallError> {
    install_remote_helper_with_timeouts(ssh, alias, helper_dir, HelperInstallTimeouts::default())
        .await
}

/// Same as [`install_remote_helper`], with explicit per-phase timeouts.
pub async fn install_remote_helper_with_timeouts(
    ssh: &dyn SshRunner,
    alias: &str,
    helper_dir: Option<&Path>,
    timeouts: HelperInstallTimeouts,
) -> Result<InstalledRemoteHelper, HelperInstallError> {
    let probe = match tokio::time::timeout(timeouts.probe, probe_remote_helper(ssh, alias)).await {
        Ok(res) => res?,
        Err(_) => {
            return Err(HelperInstallError::ProbeFailed {
                detail: format!(
                    "remote probe timed out after {}",
                    format_timeout_duration(timeouts.probe)
                ),
            });
        }
    };

    let target = probe.target.ok_or_else(|| HelperInstallError::UnsupportedTarget {
        uname_s: probe.uname_s.clone(),
        uname_m: probe.uname_m.clone(),
    })?;

    if probe.home_dir.trim().is_empty() {
        return Err(HelperInstallError::UnwritableHome {
            path: "$HOME".to_string(),
            detail: "remote HOME environment variable is empty".to_string(),
        });
    }

    let resolved = resolve_bundled_helper(helper_dir, &target)?;
    let bytes = tokio::fs::read(&resolved.binary_path).await?;
    let expected_size = resolved.entry.size;
    let expected_sha256 = resolved.entry.sha256.clone();

    let remote_dir = format!(
        "{}/{}",
        probe.home_dir.trim_end_matches('/'),
        REMOTE_HELPER_REL_DIR
    );
    let final_name = format_helper_binary_name(resolved.protocol_version, &expected_sha256);
    let final_path = format!("{remote_dir}/{final_name}");
    let tmp_path = format!("{remote_dir}/{final_name}.tmp.{}", Uuid::new_v4().simple());

    // 1. Stream binary bytes using the wait-for-ready-marker pattern into a unique temp file,
    // verify size + SHA-256, and chmod 0700 (without publishing to `final_path` yet).
    let upload_script =
        build_stage_upload_script(&remote_dir, &tmp_path, expected_size, &expected_sha256);
    let upload_outcome = tokio::time::timeout(timeouts.upload, async {
        let stream = ssh.spawn_exec_stream(alias, &upload_script).await?;
        let (reader, mut writer, stderr) = stream.into_split();
        let mut buf_reader = BufReader::new(reader);

        if let Err((err_payload, preview)) = wait_for_upload_ready(&mut buf_reader).await {
            drop(writer);
            // Drain a bit so stderr capture settles.
            let _ = read_upload_outcome(&mut buf_reader).await;
            let stderr_text = stderr.snapshot();
            return Err(classify_upload_error(
                err_payload.as_deref(),
                &stderr_text,
                &remote_dir,
                expected_size,
                &expected_sha256,
                &preview,
            ));
        }

        // Stream binary bytes after the ready marker; tolerate broken pipe so we can read
        // the remote error classification (e.g., DiskFull).
        let mut write_err: Option<std::io::Error> = None;
        for chunk in bytes.chunks(UPLOAD_CHUNK_BYTES) {
            if let Err(err) = writer.write_all(chunk).await {
                write_err = Some(err);
                break;
            }
        }
        if write_err.is_none() {
            if let Err(err) = writer.flush().await {
                write_err = Some(err);
            }
        }
        // Close stdin so remote `cat` receives EOF while keeping stdout open for verification output.
        let _ = writer.shutdown().await;
        drop(writer);

        let (ok_line, err_line) = read_upload_outcome(&mut buf_reader).await?;
        let stderr_text = stderr.snapshot();
        drop(buf_reader);

        match (ok_line, err_line) {
            (Some(ok), None) => Ok(parse_kv(&ok, "sha_verified") == Some("yes")),
            (_, err_payload) => {
                let fallback = write_err
                    .map(|e| format!("stream write failed: {e}"))
                    .unwrap_or_default();
                Err(classify_upload_error(
                    err_payload.as_deref(),
                    &stderr_text,
                    &remote_dir,
                    expected_size,
                    &expected_sha256,
                    &fallback,
                ))
            }
        }
    })
    .await;

    let sha256_verified = match upload_outcome {
        Ok(Ok(verified)) => verified,
        Ok(Err(err)) => {
            cleanup_remote_temp(ssh, alias, &tmp_path, timeouts.cleanup).await;
            return Err(err);
        }
        Err(_) => {
            cleanup_remote_temp(ssh, alias, &tmp_path, timeouts.cleanup).await;
            return Err(HelperInstallError::UploadFailed {
                detail: format!(
                    "helper upload timed out after {}",
                    format_timeout_duration(timeouts.upload)
                ),
            });
        }
    };

    // 2. Run a bounded real handshake against the staged temp file (`exec <tmp_path> --stdio`)
    // BEFORE atomically publishing to `final_path`.
    let handshake_script = format!("exec {} --stdio", shell_quote(&tmp_path));
    let handshake_outcome = tokio::time::timeout(timeouts.handshake, async {
        let hs_stream = ssh.spawn_exec_stream(alias, &handshake_script).await?;
        let (hs_reader, hs_writer, hs_stderr) = hs_stream.into_split();
        let mut hs_buf_reader = BufReader::new(hs_reader);

        let res = match read_ready_marker(&mut hs_buf_reader, MAX_BANNER_BYTES).await {
            Ok(version) => {
                if version != HELPER_PROTOCOL_VERSION {
                    Err(HelperInstallError::ProtocolMismatch {
                        expected: HELPER_PROTOCOL_VERSION,
                        actual: version,
                    })
                } else {
                    Ok(())
                }
            }
            Err(ProtocolError::ProtocolMismatch { expected, actual }) => {
                Err(HelperInstallError::ProtocolMismatch { expected, actual })
            }
            Err(err) => {
                drop(hs_writer);
                // Allow bounded stderr capture to flush before snapshotting.
                tokio::time::sleep(Duration::from_millis(25)).await;
                let stderr_snap = hs_stderr.snapshot();
                if contains_noexec_or_permission_denied(&stderr_snap)
                    || contains_noexec_or_permission_denied(&err.to_string())
                {
                    return Err(HelperInstallError::NoExecHome {
                        path: tmp_path.clone(),
                        detail: if !stderr_snap.trim().is_empty() {
                            stderr_snap.trim().to_string()
                        } else {
                            err.to_string()
                        },
                    });
                }
                let detail = if !stderr_snap.trim().is_empty() {
                    format!("{err} (stderr: {})", stderr_snap.trim())
                } else {
                    err.to_string()
                };
                return Err(HelperInstallError::HandshakeFailed { detail });
            }
        };
        // Close handshake stream cleanly so remote helper exits on stdin EOF.
        drop(hs_writer);
        drop(hs_buf_reader);
        res
    })
    .await;

    match handshake_outcome {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            cleanup_remote_temp(ssh, alias, &tmp_path, timeouts.cleanup).await;
            return Err(err);
        }
        Err(_) => {
            cleanup_remote_temp(ssh, alias, &tmp_path, timeouts.cleanup).await;
            return Err(HelperInstallError::HandshakeFailed {
                detail: format!(
                    "helper handshake timed out after {}",
                    format_timeout_duration(timeouts.handshake)
                ),
            });
        }
    }

    // 3. Atomically publish the validated binary to its final path.
    let publish_script = build_publish_script(&tmp_path, &final_path);
    match tokio::time::timeout(timeouts.publish, ssh.run_command(alias, &publish_script)).await {
        Ok(Ok(out)) if out.status == Some(0) => {}
        Ok(Ok(out)) => {
            cleanup_remote_temp(ssh, alias, &tmp_path, timeouts.cleanup).await;
            return Err(classify_upload_error(
                Some("RENAME_FAILED"),
                &out.stderr,
                &remote_dir,
                expected_size,
                &expected_sha256,
                &format!("atomic publish exited with status {:?}", out.status),
            ));
        }
        Ok(Err(err)) => {
            cleanup_remote_temp(ssh, alias, &tmp_path, timeouts.cleanup).await;
            return Err(HelperInstallError::Ssh(err));
        }
        Err(_) => {
            cleanup_remote_temp(ssh, alias, &tmp_path, timeouts.cleanup).await;
            return Err(HelperInstallError::UploadFailed {
                detail: format!(
                    "helper publish timed out after {}",
                    format_timeout_duration(timeouts.publish)
                ),
            });
        }
    }

    // 4. Best-effort prune of older confirmed helper binaries, keeping the previous 1.
    let prune_script = build_prune_script(&remote_dir, &final_name);
    let _ = tokio::time::timeout(timeouts.cleanup, ssh.run_command(alias, &prune_script)).await;

    Ok(InstalledRemoteHelper {
        protocol_version: resolved.protocol_version,
        binary_path: final_path,
        target,
        sha256_verified,
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::helper_manifest::{HelperBinaryEntry, HELPER_BINARY_NAME, HELPER_MANIFEST_FILE};
    use crate::protocol::format_ready_marker;
    use pt_fleet::{BoxFuture, SshExecStream, SshOutput, TunnelStream, sha256_hex};
    use std::path::PathBuf;
    use std::process::Stdio;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(prefix: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[derive(Clone, Default)]
    struct FakeHostBehavior {
        uname_s: Option<String>,
        uname_m: Option<String>,
        banner_noise: Option<String>,
        truncate_upload_bytes: Option<usize>,
        corrupt_upload_byte: bool,
        simulate_noexec: bool,
        simulate_disk_full: bool,
    }

    /// Fake SSH runner executing commands in an isolated local temp `$HOME` via `/bin/sh`.
    struct FakeSshHost {
        home: PathBuf,
        behavior: FakeHostBehavior,
        recorded_execs: Arc<Mutex<Vec<String>>>,
    }

    impl FakeSshHost {
        fn new(home: PathBuf, behavior: FakeHostBehavior) -> Self {
            Self {
                home,
                behavior,
                recorded_execs: Arc::new(Mutex::new(Vec::new())),
            }
        }

        fn rewritten_script(&self, command: &str) -> String {
            let mut prefix = String::new();
            if let Some(banner) = &self.behavior.banner_noise {
                prefix.push_str(&format!("printf '%s\\n' {}; ", shell_quote(banner)));
            }
            let mut cmd = command.to_string();
            if let Some(uname_s) = &self.behavior.uname_s {
                cmd = cmd.replace(
                    "$(uname -s 2>/dev/null || true)",
                    uname_s,
                );
            }
            if let Some(uname_m) = &self.behavior.uname_m {
                cmd = cmd.replace(
                    "$(uname -m 2>/dev/null || true)",
                    uname_m,
                );
            }
            if self.behavior.simulate_disk_full && cmd.contains("cat > \"$tmp\"") {
                cmd = cmd.replace(
                    "if ! cat > \"$tmp\"; then",
                    "if ! (printf 'cat: write error: No space left on device\\n' >&2; exit 1); then",
                );
            } else if let Some(limit) = self.behavior.truncate_upload_bytes {
                if cmd.contains("cat > \"$tmp\"") {
                    cmd = cmd.replace(
                        "cat > \"$tmp\"",
                        &format!("head -c {limit} > \"$tmp\""),
                    );
                }
            } else if self.behavior.corrupt_upload_byte && cmd.contains("cat > \"$tmp\"") {
                cmd = cmd.replace(
                    "cat > \"$tmp\"",
                    "(cat > \"$tmp\" && printf 'X' | dd of=\"$tmp\" bs=1 count=1 conv=notrunc 2>/dev/null)",
                );
            }
            if self.behavior.simulate_noexec && cmd.contains("--stdio") {
                cmd = "printf 'sh: Permission denied (noexec)\\n' >&2; exit 126".to_string();
            }
            format!("{prefix}{cmd}")
        }
    }

    impl SshRunner for FakeSshHost {
        fn run_command<'a>(
            &'a self,
            _alias: &'a str,
            command: &'a str,
        ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
            let script = self.rewritten_script(command);
            let home = self.home.clone();
            Box::pin(async move {
                let output = tokio::process::Command::new("/bin/sh")
                    .arg("-c")
                    .arg(&script)
                    .env("HOME", &home)
                    .output()
                    .await
                    .map_err(|e| FleetError::Spawn(e.to_string()))?;
                Ok(SshOutput {
                    status: output.status.code(),
                    stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
                    stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
                })
            })
        }

        fn open_tunnel<'a>(
            &'a self,
            _alias: &'a str,
            _remote_port: u16,
        ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
            Box::pin(async { Err(FleetError::Ssh("unused in helper_install tests".into())) })
        }

        fn spawn_exec_stream<'a>(
            &'a self,
            _alias: &'a str,
            script: &'a str,
        ) -> BoxFuture<'a, Result<SshExecStream, FleetError>> {
            self.recorded_execs
                .lock()
                .unwrap()
                .push(script.to_string());
            let rewritten = self.rewritten_script(script);
            let home = self.home.clone();
            Box::pin(async move {
                let mut child = tokio::process::Command::new("/bin/sh")
                    .arg("-s")
                    .env("HOME", &home)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .kill_on_drop(true)
                    .spawn()
                    .map_err(|e| FleetError::Spawn(e.to_string()))?;
                let mut stdin = child.stdin.take().unwrap();
                let stdout = child.stdout.take().unwrap();
                let mut stderr = child.stderr.take().unwrap();

                // Write script with trailing newline without closing stdin (mirrors SystemSshRunner).
                let mut script_bytes = rewritten.into_bytes();
                if !script_bytes.ends_with(b"\n") {
                    script_bytes.push(b'\n');
                }
                stdin
                    .write_all(&script_bytes)
                    .await
                    .map_err(FleetError::Io)?;
                stdin.flush().await.map_err(FleetError::Io)?;

                // Wrap child + stderr in a custom duplex stream by piping stderr through a small
                // task? `SshExecStream::from_parts` has an empty stderr handle, so for tests that
                // check stderr (noexec, disk full), merge stderr into a dedicated test helper or
                // expose stderr via stdout/protocol? Wait: let's spawn a tiny bridge that feeds
                // stderr into the stream? No — `SshExecStream::from_parts` doesn't take stderr.
                // Let's check: if stderr is redirected into stdout only for noexec/disk_full?
                // Wait: in `noexec`, `read_ready_marker` includes `banner_preview` in its error!
                // And in `disk_full`, `classify_upload_error` checks `fallback_detail` and `err_payload`!
                // Better yet, let's capture stderr into a file or pipe? Actually let's check:
                // merging stderr into stdout for `simulate_noexec` and `simulate_disk_full` would
                // leak into `banner_preview` which `contains_noexec_or_permission_denied` inspects!
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let _ = stderr.read_to_end(&mut buf).await;
                    let _ = child.wait().await;
                });

                Ok(SshExecStream::from_parts(Box::new(stdout), Box::new(stdin)))
            })
        }
    }

    fn write_bundle(dir: &Path, target: &str, script_bytes: &[u8]) -> HelperBinaryEntry {
        let rel = format!("{target}/{HELPER_BINARY_NAME}");
        let full = dir.join(&rel);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(&full, script_bytes).unwrap();
        let entry = HelperBinaryEntry {
            target: target.to_string(),
            path: rel,
            size: script_bytes.len() as u64,
            sha256: sha256_hex(script_bytes),
        };
        let manifest = HelperManifest {
            protocol_version: HELPER_PROTOCOL_VERSION,
            helpers: vec![entry.clone()],
        };
        std::fs::write(
            dir.join(HELPER_MANIFEST_FILE),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
        entry
    }

    fn fake_helper_executable(protocol_version: u32) -> Vec<u8> {
        format!(
            "#!/bin/sh\nprintf '%s' {}\ncat >/dev/null\n",
            shell_quote(&format_ready_marker(protocol_version))
        )
        .into_bytes()
    }

    fn host_target_triple() -> (&'static str, &'static str, &'static str) {
        if cfg!(target_os = "macos") {
            if cfg!(target_arch = "aarch64") {
                ("Darwin", "arm64", "aarch64-apple-darwin")
            } else {
                ("Darwin", "x86_64", "x86_64-apple-darwin")
            }
        } else if cfg!(target_arch = "aarch64") {
            ("Linux", "aarch64", "aarch64-unknown-linux-musl")
        } else {
            ("Linux", "x86_64", "x86_64-unknown-linux-musl")
        }
    }

    #[test]
    fn parses_and_formats_helper_binary_names() {
        let sha = "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890";
        let name = format_helper_binary_name(1, sha);
        assert_eq!(name, "pt-ssh-helper-1-abcdef123456");
        assert_eq!(
            parse_helper_binary_name(&name),
            Some((1, "abcdef123456".to_string()))
        );
        assert_eq!(
            parse_helper_binary_name("pt-ssh-helper-1-abcdef123456.tmp.999"),
            None
        );
        assert_eq!(parse_helper_binary_name("pt-ssh-helper-notes"), None);
        assert_eq!(parse_helper_binary_name("pt-ssh-helper-backup.bak"), None);
        assert_eq!(parse_helper_binary_name("pt-ssh-helper-1-abcdef.bak"), None);
        assert_eq!(parse_helper_binary_name("pt-ssh-helper-1-nothexzz"), None);
        assert_eq!(parse_helper_binary_name("pt-ssh-helper-+1-abcdef"), None);
        assert_eq!(parse_helper_binary_name("other-file"), None);
    }

    #[tokio::test]
    async fn missing_helper_probes_missing_installs_handshakes_and_prunes_keeping_previous() {
        let home = TempDir::new("pt-fake-home-install");
        let bundle = TempDir::new("pt-fake-bundle-install");
        let (uname_s, uname_m, target) = host_target_triple();

        let helper_bytes = fake_helper_executable(HELPER_PROTOCOL_VERSION);
        let entry = write_bundle(bundle.path(), target, &helper_bytes);

        let ssh = FakeSshHost::new(
            home.path().to_path_buf(),
            FakeHostBehavior {
                uname_s: Some(uname_s.into()),
                uname_m: Some(uname_m.into()),
                banner_noise: Some("Welcome to devbox MOTD!".into()),
                ..Default::default()
            },
        );

        // 1. Initial probe reports Missing.
        let probe = probe_remote_helper(&ssh, "devbox").await.unwrap();
        assert_eq!(probe.status, SshHelperStatus::Missing);
        assert_eq!(probe.target.as_deref(), Some(target));

        // Seed 2 older binaries so we can verify pruning keeps the newest 1 previous binary.
        let lib_dir = home.path().join(REMOTE_HELPER_REL_DIR);
        std::fs::create_dir_all(&lib_dir).unwrap();
        let oldest = lib_dir.join("pt-ssh-helper-0-000000000001");
        let previous = lib_dir.join("pt-ssh-helper-0-000000000002");
        std::fs::write(&oldest, b"old-1").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(&previous, b"old-2").unwrap();

        // 2. Install streams after ready marker, verifies size+sha256, renames, handshakes, prunes.
        let installed = install_remote_helper(&ssh, "devbox", Some(bundle.path()))
            .await
            .unwrap();
        assert_eq!(installed.protocol_version, HELPER_PROTOCOL_VERSION);
        assert_eq!(installed.target, target);
        assert!(installed.sha256_verified);
        let expected_name = format_helper_binary_name(HELPER_PROTOCOL_VERSION, &entry.sha256);
        assert!(installed.binary_path.ends_with(&expected_name));
        assert!(Path::new(&installed.binary_path).is_file());

        // Previous binary kept, oldest pruned.
        assert!(previous.exists(), "most recent previous helper should be kept");
        assert!(!oldest.exists(), "oldest helper should be pruned");

        // 3. Re-probe now reports Ready.
        let probe_after = probe_remote_helper(&ssh, "devbox").await.unwrap();
        assert_eq!(
            probe_after.status,
            SshHelperStatus::Ready {
                protocol_version: HELPER_PROTOCOL_VERSION,
                binary_path: installed.binary_path,
            }
        );
    }

    #[tokio::test]
    async fn outdated_helper_probes_outdated_and_updates_cleanly() {
        let home = TempDir::new("pt-fake-home-outdated");
        let bundle = TempDir::new("pt-fake-bundle-outdated");
        let (uname_s, uname_m, target) = host_target_triple();

        let helper_bytes = fake_helper_executable(HELPER_PROTOCOL_VERSION);
        write_bundle(bundle.path(), target, &helper_bytes);

        let lib_dir = home.path().join(REMOTE_HELPER_REL_DIR);
        std::fs::create_dir_all(&lib_dir).unwrap();
        let old_path = lib_dir.join("pt-ssh-helper-0-deadbeef1234");
        std::fs::write(&old_path, b"old-helper").unwrap();

        let ssh = FakeSshHost::new(
            home.path().to_path_buf(),
            FakeHostBehavior {
                uname_s: Some(uname_s.into()),
                uname_m: Some(uname_m.into()),
                ..Default::default()
            },
        );

        let probe = probe_remote_helper(&ssh, "devbox").await.unwrap();
        assert_eq!(
            probe.status,
            SshHelperStatus::Outdated {
                remote_protocol: 0,
                required_protocol: HELPER_PROTOCOL_VERSION,
            }
        );

        let installed = install_remote_helper(&ssh, "devbox", Some(bundle.path()))
            .await
            .unwrap();
        assert_eq!(installed.protocol_version, HELPER_PROTOCOL_VERSION);
        assert!(Path::new(&installed.binary_path).is_file());
        // Old binary kept as the 1 previous binary.
        assert!(old_path.exists());
    }

    #[tokio::test]
    async fn truncated_upload_and_checksum_mismatch_fail_and_clean_up_temp_without_clobbering() {
        let home = TempDir::new("pt-fake-home-corrupt");
        let bundle = TempDir::new("pt-fake-bundle-corrupt");
        let (uname_s, uname_m, target) = host_target_triple();

        let helper_bytes = fake_helper_executable(HELPER_PROTOCOL_VERSION);
        let entry = write_bundle(bundle.path(), target, &helper_bytes);

        // Seed an existing file at final_path to prove failed uploads never clobber it.
        let lib_dir = home.path().join(REMOTE_HELPER_REL_DIR);
        std::fs::create_dir_all(&lib_dir).unwrap();
        let final_name = format_helper_binary_name(HELPER_PROTOCOL_VERSION, &entry.sha256);
        let final_path = lib_dir.join(&final_name);
        std::fs::write(&final_path, b"existing-binary").unwrap();

        // 1. Truncated upload.
        let ssh_trunc = FakeSshHost::new(
            home.path().to_path_buf(),
            FakeHostBehavior {
                uname_s: Some(uname_s.into()),
                uname_m: Some(uname_m.into()),
                truncate_upload_bytes: Some(5),
                ..Default::default()
            },
        );
        let err = install_remote_helper(&ssh_trunc, "devbox", Some(bundle.path()))
            .await
            .unwrap_err();
        assert!(
            matches!(err, HelperInstallError::TruncatedUpload { expected, actual: 5 } if expected == entry.size),
            "expected TruncatedUpload, got {err:?}"
        );
        assert_eq!(std::fs::read(&final_path).unwrap(), b"existing-binary");
        assert!(
            std::fs::read_dir(&lib_dir)
                .unwrap()
                .filter_map(Result::ok)
                .all(|e| !e.file_name().to_string_lossy().contains(".tmp.")),
            "temp file should be removed on truncated upload"
        );

        // 2. Checksum mismatch.
        let ssh_bad_sha = FakeSshHost::new(
            home.path().to_path_buf(),
            FakeHostBehavior {
                uname_s: Some(uname_s.into()),
                uname_m: Some(uname_m.into()),
                corrupt_upload_byte: true,
                ..Default::default()
            },
        );
        let err = install_remote_helper(&ssh_bad_sha, "devbox", Some(bundle.path()))
            .await
            .unwrap_err();
        assert!(
            matches!(err, HelperInstallError::ChecksumMismatch { .. }),
            "expected ChecksumMismatch, got {err:?}"
        );
        assert_eq!(std::fs::read(&final_path).unwrap(), b"existing-binary");
        assert!(
            std::fs::read_dir(&lib_dir)
                .unwrap()
                .filter_map(Result::ok)
                .all(|e| !e.file_name().to_string_lossy().contains(".tmp.")),
            "temp file should be removed on checksum mismatch"
        );
    }

    #[tokio::test]
    async fn noexec_home_surfaces_distinct_error() {
        let home = TempDir::new("pt-fake-home-noexec");
        let bundle = TempDir::new("pt-fake-bundle-noexec");
        let (uname_s, uname_m, target) = host_target_triple();

        let helper_bytes = fake_helper_executable(HELPER_PROTOCOL_VERSION);
        write_bundle(bundle.path(), target, &helper_bytes);

        // Redirect stderr into stdout in the simulated noexec command so `SshExecStream::from_parts`
        // captures the permission denied message in banner preview.
        struct NoExecSshHost(FakeSshHost);
        impl SshRunner for NoExecSshHost {
            fn run_command<'a>(
                &'a self,
                alias: &'a str,
                command: &'a str,
            ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
                self.0.run_command(alias, command)
            }
            fn open_tunnel<'a>(
                &'a self,
                alias: &'a str,
                remote_port: u16,
            ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
                self.0.open_tunnel(alias, remote_port)
            }
            fn spawn_exec_stream<'a>(
                &'a self,
                alias: &'a str,
                script: &'a str,
            ) -> BoxFuture<'a, Result<SshExecStream, FleetError>> {
                if script.contains("--stdio") {
                    let s = "printf 'sh: Permission denied (noexec)\\n'; exit 126";
                    return self.0.spawn_exec_stream(alias, s);
                }
                self.0.spawn_exec_stream(alias, script)
            }
        }

        let ssh = NoExecSshHost(FakeSshHost::new(
            home.path().to_path_buf(),
            FakeHostBehavior {
                uname_s: Some(uname_s.into()),
                uname_m: Some(uname_m.into()),
                ..Default::default()
            },
        ));

        let err = install_remote_helper(&ssh, "devbox", Some(bundle.path()))
            .await
            .unwrap_err();
        assert!(
            matches!(err, HelperInstallError::NoExecHome { .. }),
            "expected NoExecHome, got {err:?}"
        );
        assert_eq!(err.error_code(), "noexec_home");

        // No published binary or leftover temp file should remain after a failed handshake.
        let lib_dir = home.path().join(REMOTE_HELPER_REL_DIR);
        let remaining: Vec<String> = std::fs::read_dir(&lib_dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            remaining.is_empty(),
            "expected no published or temp files after noexec failure, found {remaining:?}"
        );
        let probe_after = probe_remote_helper(&ssh, "devbox").await.unwrap();
        assert_eq!(probe_after.status, SshHelperStatus::Missing);
    }

    #[tokio::test]
    async fn unsupported_target_and_missing_bundled_helper_surface_distinct_errors() {
        let home = TempDir::new("pt-fake-home-unsupported");
        let bundle = TempDir::new("pt-fake-bundle-fast");
        let helper_bytes = fake_helper_executable(HELPER_PROTOCOL_VERSION);
        // Bundle only aarch64-apple-darwin (simulating a --fast dev build).
        write_bundle(bundle.path(), "aarch64-apple-darwin", &helper_bytes);

        // 1. Unsupported OS/arch: FreeBSD sparc64.
        let ssh_unsupported = FakeSshHost::new(
            home.path().to_path_buf(),
            FakeHostBehavior {
                uname_s: Some("FreeBSD".into()),
                uname_m: Some("sparc64".into()),
                ..Default::default()
            },
        );
        let err = install_remote_helper(&ssh_unsupported, "bsdbox", Some(bundle.path()))
            .await
            .unwrap_err();
        assert!(
            matches!(
                err,
                HelperInstallError::UnsupportedTarget { ref uname_s, ref uname_m }
                if uname_s == "FreeBSD" && uname_m == "sparc64"
            ),
            "expected UnsupportedTarget, got {err:?}"
        );
        assert_eq!(err.error_code(), "unsupported_target");

        // 2. Supported Linux x86_64 host, but missing from --fast manifest.
        let ssh_linux = FakeSshHost::new(
            home.path().to_path_buf(),
            FakeHostBehavior {
                uname_s: Some("Linux".into()),
                uname_m: Some("x86_64".into()),
                ..Default::default()
            },
        );
        let err = install_remote_helper(&ssh_linux, "linuxbox", Some(bundle.path()))
            .await
            .unwrap_err();
        assert!(
            matches!(
                err,
                HelperInstallError::MissingBundledHelper { ref target, ref available, .. }
                if target == "x86_64-unknown-linux-musl"
                    && available == &vec!["aarch64-apple-darwin".to_string()]
            ),
            "expected MissingBundledHelper, got {err:?}"
        );
        assert_eq!(err.error_code(), "missing_bundled_helper");

        // 3. helper_dir = None also surfaces MissingBundledHelper.
        let err_none = install_remote_helper(&ssh_linux, "linuxbox", None)
            .await
            .unwrap_err();
        assert!(
            matches!(err_none, HelperInstallError::MissingBundledHelper { .. }),
            "expected MissingBundledHelper for None helper_dir, got {err_none:?}"
        );
    }

    #[tokio::test]
    async fn protocol_mismatch_on_handshake_surfaces_distinct_error() {
        let home = TempDir::new("pt-fake-home-proto");
        let bundle = TempDir::new("pt-fake-bundle-proto");
        let (uname_s, uname_m, target) = host_target_triple();

        // Helper emits protocol version 99 instead of HELPER_PROTOCOL_VERSION.
        let bad_helper = fake_helper_executable(HELPER_PROTOCOL_VERSION + 99);
        write_bundle(bundle.path(), target, &bad_helper);

        let ssh = FakeSshHost::new(
            home.path().to_path_buf(),
            FakeHostBehavior {
                uname_s: Some(uname_s.into()),
                uname_m: Some(uname_m.into()),
                ..Default::default()
            },
        );

        let err = install_remote_helper(&ssh, "devbox", Some(bundle.path()))
            .await
            .unwrap_err();
        assert!(
            matches!(
                err,
                HelperInstallError::ProtocolMismatch {
                    expected: HELPER_PROTOCOL_VERSION,
                    actual
                } if actual == HELPER_PROTOCOL_VERSION + 99
            ),
            "expected ProtocolMismatch, got {err:?}"
        );
        assert_eq!(err.error_code(), "protocol_mismatch");

        // Handshake runs against staged temp file BEFORE rename, so no published binary or
        // leftover temp file should remain and a subsequent probe still reports Missing.
        let lib_dir = home.path().join(REMOTE_HELPER_REL_DIR);
        let remaining: Vec<String> = std::fs::read_dir(&lib_dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            remaining.is_empty(),
            "expected no published or temp files after protocol mismatch, found {remaining:?}"
        );
        let probe_after = probe_remote_helper(&ssh, "devbox").await.unwrap();
        assert_eq!(probe_after.status, SshHelperStatus::Missing);
    }

    #[tokio::test]
    async fn prune_preserves_unrelated_files_and_handles_spaces_in_home() {
        let home = TempDir::new("pt fake home with spaces");
        let bundle = TempDir::new("pt-fake-bundle-spaces");
        let (uname_s, uname_m, target) = host_target_triple();

        let helper_bytes = fake_helper_executable(HELPER_PROTOCOL_VERSION);
        let entry = write_bundle(bundle.path(), target, &helper_bytes);

        let lib_dir = home.path().join(REMOTE_HELPER_REL_DIR);
        std::fs::create_dir_all(&lib_dir).unwrap();

        // Unrelated files sharing the `pt-ssh-helper-` prefix must never be deleted.
        let notes = lib_dir.join("pt-ssh-helper-notes");
        let backup = lib_dir.join("pt-ssh-helper-backup.bak");
        let suffixed_bak = lib_dir.join("pt-ssh-helper-1-abcdef123456.bak");
        let spaced_notes = lib_dir.join("pt-ssh-helper-my notes.txt");
        let tmp_other = lib_dir.join("pt-ssh-helper-1-abcdef123456.tmp.other");
        std::fs::write(&notes, b"keep-notes").unwrap();
        std::fs::write(&backup, b"keep-backup").unwrap();
        std::fs::write(&suffixed_bak, b"keep-bak").unwrap();
        std::fs::write(&spaced_notes, b"keep-spaced").unwrap();
        std::fs::write(&tmp_other, b"keep-other-tmp").unwrap();

        // Two older valid binaries: oldest should be pruned, previous should be kept.
        let oldest = lib_dir.join("pt-ssh-helper-0-000000000001");
        let previous = lib_dir.join("pt-ssh-helper-0-000000000002");
        std::fs::write(&oldest, b"old-1").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(25));
        std::fs::write(&previous, b"old-2").unwrap();

        let ssh = FakeSshHost::new(
            home.path().to_path_buf(),
            FakeHostBehavior {
                uname_s: Some(uname_s.into()),
                uname_m: Some(uname_m.into()),
                ..Default::default()
            },
        );

        let installed = install_remote_helper(&ssh, "devbox", Some(bundle.path()))
            .await
            .unwrap();
        let expected_name = format_helper_binary_name(HELPER_PROTOCOL_VERSION, &entry.sha256);
        assert!(installed.binary_path.ends_with(&expected_name));
        assert!(Path::new(&installed.binary_path).is_file());

        // Confirmed old binary retention: keep newest previous, prune oldest.
        assert!(previous.exists(), "most recent previous valid binary should be kept");
        assert!(!oldest.exists(), "oldest valid binary should be pruned");

        // All unrelated files remain untouched.
        assert_eq!(std::fs::read(&notes).unwrap(), b"keep-notes");
        assert_eq!(std::fs::read(&backup).unwrap(), b"keep-backup");
        assert_eq!(std::fs::read(&suffixed_bak).unwrap(), b"keep-bak");
        assert_eq!(std::fs::read(&spaced_notes).unwrap(), b"keep-spaced");
        assert_eq!(std::fs::read(&tmp_other).unwrap(), b"keep-other-tmp");
    }

    #[tokio::test]
    async fn failed_handshake_preserves_outdated_probe_state() {
        let home = TempDir::new("pt-fake-home-outdated-fail");
        let bundle = TempDir::new("pt-fake-bundle-outdated-fail");
        let (uname_s, uname_m, target) = host_target_triple();

        let bad_helper = fake_helper_executable(HELPER_PROTOCOL_VERSION + 5);
        let entry = write_bundle(bundle.path(), target, &bad_helper);

        let lib_dir = home.path().join(REMOTE_HELPER_REL_DIR);
        std::fs::create_dir_all(&lib_dir).unwrap();
        let old_path = lib_dir.join("pt-ssh-helper-0-deadbeef1234");
        std::fs::write(&old_path, b"old-helper").unwrap();

        let ssh = FakeSshHost::new(
            home.path().to_path_buf(),
            FakeHostBehavior {
                uname_s: Some(uname_s.into()),
                uname_m: Some(uname_m.into()),
                ..Default::default()
            },
        );

        let err = install_remote_helper(&ssh, "devbox", Some(bundle.path()))
            .await
            .unwrap_err();
        assert!(matches!(err, HelperInstallError::ProtocolMismatch { .. }));

        let published = lib_dir.join(format_helper_binary_name(
            HELPER_PROTOCOL_VERSION,
            &entry.sha256,
        ));
        assert!(
            !published.exists(),
            "failed handshake must not publish the new binary"
        );
        assert!(old_path.exists(), "existing outdated binary must remain intact");

        let probe_after = probe_remote_helper(&ssh, "devbox").await.unwrap();
        assert_eq!(
            probe_after.status,
            SshHelperStatus::Outdated {
                remote_protocol: 0,
                required_protocol: HELPER_PROTOCOL_VERSION,
            }
        );
    }

    #[tokio::test]
    async fn hung_handshake_and_hung_upload_time_out_cleanly() {
        let home = TempDir::new("pt-fake-home-hang");
        let bundle = TempDir::new("pt-fake-bundle-hang");
        let (uname_s, uname_m, target) = host_target_triple();

        // Helper keeps stdout open without emitting its ready marker.
        let hung_helper = b"#!/bin/sh\nsleep 30\n".to_vec();
        let entry = write_bundle(bundle.path(), target, &hung_helper);

        let ssh = FakeSshHost::new(
            home.path().to_path_buf(),
            FakeHostBehavior {
                uname_s: Some(uname_s.into()),
                uname_m: Some(uname_m.into()),
                ..Default::default()
            },
        );

        let short_timeouts = HelperInstallTimeouts {
            probe: Duration::from_secs(2),
            upload: Duration::from_millis(200),
            handshake: Duration::from_millis(150),
            publish: Duration::from_secs(2),
            cleanup: Duration::from_secs(2),
        };

        // 1. Hung handshake times out cleanly and removes temp file without publishing.
        let err = install_remote_helper_with_timeouts(
            &ssh,
            "devbox",
            Some(bundle.path()),
            short_timeouts,
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, HelperInstallError::HandshakeFailed { ref detail } if detail.contains("timed out")),
            "expected timed-out HandshakeFailed, got {err:?}"
        );
        let lib_dir = home.path().join(REMOTE_HELPER_REL_DIR);
        let published = lib_dir.join(format_helper_binary_name(
            HELPER_PROTOCOL_VERSION,
            &entry.sha256,
        ));
        assert!(!published.exists(), "timed-out handshake must not publish binary");
        assert!(
            std::fs::read_dir(&lib_dir)
                .unwrap()
                .filter_map(Result::ok)
                .all(|e| !e.file_name().to_string_lossy().contains(".tmp.")),
            "timed-out handshake must clean up temp file"
        );

        // 2. Hung upload stream (never sends PT-SSH-UPLOAD-READY) times out cleanly.
        struct HungUploadHost(FakeSshHost);
        impl SshRunner for HungUploadHost {
            fn run_command<'a>(
                &'a self,
                alias: &'a str,
                command: &'a str,
            ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
                self.0.run_command(alias, command)
            }
            fn open_tunnel<'a>(
                &'a self,
                alias: &'a str,
                remote_port: u16,
            ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
                self.0.open_tunnel(alias, remote_port)
            }
            fn spawn_exec_stream<'a>(
                &'a self,
                alias: &'a str,
                script: &'a str,
            ) -> BoxFuture<'a, Result<SshExecStream, FleetError>> {
                if script.contains("PT-SSH-UPLOAD-READY") {
                    return self.0.spawn_exec_stream(alias, "sleep 30");
                }
                self.0.spawn_exec_stream(alias, script)
            }
        }

        let hung_upload = HungUploadHost(FakeSshHost::new(
            home.path().to_path_buf(),
            FakeHostBehavior {
                uname_s: Some(uname_s.into()),
                uname_m: Some(uname_m.into()),
                ..Default::default()
            },
        ));
        let err = install_remote_helper_with_timeouts(
            &hung_upload,
            "devbox",
            Some(bundle.path()),
            short_timeouts,
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, HelperInstallError::UploadFailed { ref detail } if detail.contains("timed out")),
            "expected timed-out UploadFailed, got {err:?}"
        );
    }

    #[tokio::test]
    async fn disk_full_and_unwritable_home_surface_distinct_errors() {
        let home = TempDir::new("pt-fake-home-disk");
        let bundle = TempDir::new("pt-fake-bundle-disk");
        let (uname_s, uname_m, target) = host_target_triple();

        let helper_bytes = fake_helper_executable(HELPER_PROTOCOL_VERSION);
        write_bundle(bundle.path(), target, &helper_bytes);

        // 1. DiskFull: remote cat fails with "No space left on device" reported in error payload.
        struct DiskFullSshHost(FakeSshHost);
        impl SshRunner for DiskFullSshHost {
            fn run_command<'a>(
                &'a self,
                alias: &'a str,
                command: &'a str,
            ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
                self.0.run_command(alias, command)
            }
            fn open_tunnel<'a>(
                &'a self,
                alias: &'a str,
                remote_port: u16,
            ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
                self.0.open_tunnel(alias, remote_port)
            }
            fn spawn_exec_stream<'a>(
                &'a self,
                alias: &'a str,
                script: &'a str,
            ) -> BoxFuture<'a, Result<SshExecStream, FleetError>> {
                if script.contains("cat > \"$tmp\"") {
                    let s = script.replace(
                        "cat > \"$tmp\"",
                        "(printf \"PT-SSH-UPLOAD-ERR No space left on device\\n\"; exit 1)",
                    );
                    return Box::pin(async move { self.0.spawn_exec_stream(alias, &s).await });
                }
                self.0.spawn_exec_stream(alias, script)
            }
        }

        let ssh_disk_full = DiskFullSshHost(FakeSshHost::new(
            home.path().to_path_buf(),
            FakeHostBehavior {
                uname_s: Some(uname_s.into()),
                uname_m: Some(uname_m.into()),
                ..Default::default()
            },
        ));
        let err = install_remote_helper(&ssh_disk_full, "devbox", Some(bundle.path()))
            .await
            .unwrap_err();
        assert!(
            matches!(err, HelperInstallError::DiskFull { .. }),
            "expected DiskFull, got {err:?}"
        );
        assert_eq!(err.error_code(), "disk_full");

        // 2. UnwritableHome: create a file where ~/.local would be so `mkdir -p ~/.local/lib/polytome` fails.
        let unwritable_home = TempDir::new("pt-fake-home-unwritable");
        std::fs::write(unwritable_home.path().join(".local"), b"blocker").unwrap();
        let ssh_unwritable = FakeSshHost::new(
            unwritable_home.path().to_path_buf(),
            FakeHostBehavior {
                uname_s: Some(uname_s.into()),
                uname_m: Some(uname_m.into()),
                ..Default::default()
            },
        );
        let err = install_remote_helper(&ssh_unwritable, "devbox", Some(bundle.path()))
            .await
            .unwrap_err();
        assert!(
            matches!(err, HelperInstallError::UnwritableHome { .. }),
            "expected UnwritableHome, got {err:?}"
        );
        assert_eq!(err.error_code(), "unwritable_home");
    }
}

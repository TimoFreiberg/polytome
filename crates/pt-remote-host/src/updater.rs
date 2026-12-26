use anyhow::{anyhow, bail, Context, Result};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use flate2::read::GzDecoder;
use futures_util::StreamExt;
use ml_dsa::{EncodedSignature, EncodedVerifyingKey, MlDsa65, Signature, VerifyingKey};
use pt_bridge::{UpdateStateSnapshot, UpdateStatus};
use pt_core::RpcError;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

include!(concat!(env!("OUT_DIR"), "/updater_config.rs"));

const MLDSA_CONTEXT: &[u8] = b"polytome-updater-v1";
const INITIAL_BACKGROUND_CHECK_DELAY: Duration = Duration::from_secs(10);
const PERIODIC_BACKGROUND_CHECK_INTERVAL: Duration = Duration::from_secs(4 * 60 * 60);
const PROGRESS_EMIT_BYTE_STEP: u64 = 128 * 1024;
const MAX_MANIFEST_BYTES: usize = 1024 * 1024; // 1 MiB
const MAX_ARCHIVE_BYTES: usize = 128 * 1024 * 1024; // 128 MiB
const MAX_EXTRACTED_BINARY_BYTES: usize = 256 * 1024 * 1024; // 256 MiB
const HTTP_TIMEOUT: Duration = Duration::from_secs(60);
const RESTART_FALLBACK_DELAY: Duration = Duration::from_secs(5);

pub fn current_version() -> String {
    for candidate in [
        option_env!("PT_REMOTE_HOST_VERSION"),
        option_env!("APP_VERSION"),
    ] {
        if let Some(v) = candidate.map(str::trim).filter(|s| !s.is_empty()) {
            return v.to_string();
        }
    }
    env!("CARGO_PKG_VERSION").to_string()
}

pub fn embedded_commit_sha() -> Option<String> {
    option_env!("POLYTOME_GIT_SHA")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub fn embedded_minisign_pubkey_b64() -> &'static str {
    if let Some(override_key) = option_env!("PT_REMOTE_HOST_UPDATER_PUBKEY") {
        let trimmed = override_key.trim();
        if !trimmed.is_empty() {
            return trimmed;
        }
    }
    DEFAULT_UPDATER_PUBKEY
}

pub fn embedded_mldsa_pubkey_b64() -> &'static str {
    if let Some(override_key) = option_env!("PT_REMOTE_HOST_MLDSA65_PUBKEY") {
        let trimmed = override_key.trim();
        if !trimmed.is_empty() {
            return trimmed;
        }
    }
    include_str!("../../pt-tauri/ml-dsa-65.pub").trim()
}

pub fn effective_update_endpoint() -> (String, bool) {
    if let Ok(override_url) = std::env::var("PT_REMOTE_HOST_UPDATE_ENDPOINT") {
        let trimmed = override_url.trim();
        if !trimmed.is_empty() {
            return (trimmed.to_string(), true);
        }
    }
    if let Some(override_url) = option_env!("PT_REMOTE_HOST_UPDATE_ENDPOINT") {
        let trimmed = override_url.trim();
        if !trimmed.is_empty() {
            return (trimmed.to_string(), true);
        }
    }
    (DEFAULT_UPDATE_ENDPOINT.to_string(), false)
}

fn is_truthy_env(val: &str) -> bool {
    matches!(
        val.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

pub fn updater_disabled_by_env() -> bool {
    for compile_time in [
        option_env!("PT_REMOTE_HOST_DISABLE_UPDATER"),
        option_env!("POLYTOME_DISABLE_UPDATER"),
    ] {
        if compile_time.is_some_and(is_truthy_env) {
            return true;
        }
    }
    for key in ["PT_REMOTE_HOST_DISABLE_UPDATER", "POLYTOME_DISABLE_UPDATER"] {
        if std::env::var(key).ok().is_some_and(|v| is_truthy_env(&v)) {
            return true;
        }
    }
    false
}

pub fn current_platform_target() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some("darwin-aarch64"),
        ("macos", "x86_64") => Some("darwin-x86_64"),
        ("linux", "x86_64") => Some("linux-x86_64"),
        ("linux", "aarch64") => Some("linux-aarch64"),
        _ => None,
    }
}

pub fn evaluate_updater_availability(
    service_mode: bool,
    is_debug: bool,
    disable_flag: bool,
    has_endpoint_override: bool,
    exe_path: Option<&Path>,
) -> Result<PathBuf, String> {
    if disable_flag {
        return Err("updater disabled by environment".to_string());
    }
    if is_debug && !has_endpoint_override {
        return Err("development build".to_string());
    }
    if !service_mode {
        return Err("not running in service mode".to_string());
    }
    if current_platform_target().is_none() {
        return Err("unsupported platform".to_string());
    }
    let Some(exe) = exe_path else {
        return Err("unable to determine executable path".to_string());
    };
    Ok(exe.canonicalize().unwrap_or_else(|_| exe.to_path_buf()))
}

const APPROVED_UPDATE_HOSTS: &[&str] = &[
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
    "codeload.github.com",
];

fn validate_update_url_with_allowed_host(raw: &str, custom_host: Option<&str>) -> Result<url::Url> {
    let parsed = url::Url::parse(raw).with_context(|| format!("Invalid update URL: {raw:?}"))?;
    match parsed.scheme() {
        "https" => {
            let Some(host) = parsed.host_str() else {
                bail!("Update URL is missing host: {raw:?}");
            };
            let host_lower = host.to_ascii_lowercase();
            let allowed = APPROVED_UPDATE_HOSTS.contains(&host_lower.as_str())
                || custom_host.is_some_and(|ch| ch.eq_ignore_ascii_case(&host_lower));
            if !allowed {
                bail!("Refusing unapproved update host {host:?}: {raw:?}");
            }
            Ok(parsed)
        }
        #[cfg(test)]
        "http" if matches!(parsed.host_str(), Some("127.0.0.1" | "localhost")) => Ok(parsed),
        scheme => bail!("Refusing non-HTTPS update URL (scheme={scheme:?}): {raw:?}"),
    }
}

#[cfg(test)]
fn validate_update_url(raw: &str) -> Result<url::Url> {
    validate_update_url_with_allowed_host(raw, None)
}

fn build_http_client(custom_host: Option<String>) -> Result<reqwest::Client> {
    let redirect_policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error("too many redirects");
        }
        if let Err(err) =
            validate_update_url_with_allowed_host(attempt.url().as_str(), custom_host.as_deref())
        {
            return attempt.error(err.to_string());
        }
        attempt.follow()
    });
    reqwest::Client::builder()
        .redirect(redirect_policy)
        .timeout(HTTP_TIMEOUT)
        .user_agent(format!("pt-remote-host/{}", current_version()))
        .build()
        .context("Failed to build updater HTTP client")
}

fn compute_progress_percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|&t| t > 0)?;
    let pct = downloaded.saturating_mul(100) / total;
    Some(pct.min(100) as u8)
}

fn updater_rpc_error(code: &str, message: impl Into<String>) -> RpcError {
    RpcError {
        code: code.to_string(),
        message: message.into(),
        http_status: None,
        retryable: Some(true),
        raw: None,
    }
}

pub fn is_newer_version(current: &str, candidate: &str) -> Result<bool> {
    let cur = semver::Version::parse(current.trim())
        .with_context(|| format!("Invalid current SemVer: {current:?}"))?;
    let next = semver::Version::parse(candidate.trim())
        .with_context(|| format!("Invalid candidate SemVer: {candidate:?}"))?;
    Ok(next.cmp_precedence(&cur).is_gt())
}

pub fn verify_minisign_signature(
    pubkey_b64: &str,
    expected_version: &str,
    archive_bytes: &[u8],
    sig_b64: &str,
) -> Result<()> {
    let pub_trimmed = pubkey_b64.trim();
    if pub_trimmed.is_empty() {
        bail!("Embedded minisign public key is empty");
    }
    let pub_text = String::from_utf8(
        BASE64
            .decode(pub_trimmed)
            .context("Invalid base64 minisign public key")?,
    )
    .context("Minisign public key is not valid UTF-8")?;
    let pub_lines: Vec<&str> = pub_text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if pub_lines.len() != 2 || !pub_lines[0].starts_with("untrusted comment:") {
        bail!("Minisign public key format is invalid");
    }
    let pub_raw = BASE64
        .decode(pub_lines[1])
        .context("Invalid base64 minisign public key payload")?;
    if pub_raw.len() != 42 || &pub_raw[0..2] != b"Ed" {
        bail!("Minisign public key payload must be a 42-byte Ed25519 key");
    }
    if pub_raw[10..].iter().all(|&b| b == 0) {
        bail!("Refusing all-zero minisign public key");
    }

    let pk = minisign_verify::PublicKey::decode(&pub_text)
        .map_err(|e| anyhow!("Failed to parse minisign public key: {e}"))?;

    let sig_trimmed = sig_b64.trim();
    if sig_trimmed.is_empty() {
        bail!("Minisign signature is empty");
    }
    let sig_text = String::from_utf8(
        BASE64
            .decode(sig_trimmed)
            .context("Invalid base64 minisign signature")?,
    )
    .context("Minisign signature is not valid UTF-8")?;
    let sig = minisign_verify::Signature::decode(&sig_text)
        .map_err(|e| anyhow!("Failed to parse minisign signature: {e}"))?;

    pk.verify(archive_bytes, &sig, true)
        .map_err(|e| anyhow!("Minisign signature verification failed: {e}"))?;

    let trusted_comment = sig.trusted_comment();
    let version_fields: Vec<&str> = trusted_comment
        .split_whitespace()
        .filter(|field| field.starts_with("version:"))
        .collect();
    let expected_field = format!("version:{expected_version}");
    if version_fields.len() != 1 || version_fields[0] != expected_field {
        bail!(
            "Minisign trusted comment must contain exact {expected_field} field (got: {trusted_comment:?})"
        );
    }

    Ok(())
}

pub fn mldsa_signing_payload(version: &str, archive_bytes: &[u8]) -> Vec<u8> {
    let digest = Sha256::digest(archive_bytes);
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    format!("polytome-updater-v1\nversion:{version}\nsha256:{hex}\n").into_bytes()
}

pub fn verify_mldsa65_signature(
    pubkey_b64: &str,
    expected_version: &str,
    archive_bytes: &[u8],
    sig_b64: &str,
) -> Result<()> {
    let trimmed_pub = pubkey_b64.trim();
    if trimmed_pub.is_empty() {
        bail!("Embedded ML-DSA-65 public key is empty");
    }
    let raw_pub = BASE64
        .decode(trimmed_pub)
        .context("Invalid base64 ML-DSA-65 public key")?;
    let encoded_pub: EncodedVerifyingKey<MlDsa65> = raw_pub
        .as_slice()
        .try_into()
        .map_err(|_| anyhow!("Invalid ML-DSA-65 public key length: {} bytes", raw_pub.len()))?;
    if raw_pub.iter().all(|&b| b == 0) {
        bail!("Embedded ML-DSA-65 public key is all zeros");
    }
    let vk = VerifyingKey::<MlDsa65>::decode(&encoded_pub);

    let trimmed_sig = sig_b64.trim();
    if trimmed_sig.is_empty() {
        bail!("ML-DSA-65 signature is empty");
    }
    let raw_sig = BASE64
        .decode(trimmed_sig)
        .context("Invalid base64 ML-DSA-65 signature")?;
    let encoded_sig: EncodedSignature<MlDsa65> = raw_sig
        .as_slice()
        .try_into()
        .map_err(|_| anyhow!("Invalid ML-DSA-65 signature length: {} bytes", raw_sig.len()))?;
    let sig = Signature::<MlDsa65>::decode(&encoded_sig)
        .ok_or_else(|| anyhow!("Malformed ML-DSA-65 signature"))?;

    let payload = mldsa_signing_payload(expected_version, archive_bytes);
    if !vk.verify_with_context(&payload, MLDSA_CONTEXT, &sig) {
        bail!("ML-DSA-65 signature mismatch");
    }
    Ok(())
}

pub fn extract_remote_host_binary(archive_bytes: &[u8]) -> Result<Vec<u8>> {
    let gz = GzDecoder::new(archive_bytes);
    let bounded = gz.take((MAX_EXTRACTED_BINARY_BYTES as u64).saturating_add(1));
    let mut archive = tar::Archive::new(bounded);
    let mut extracted: Option<Vec<u8>> = None;

    for entry_res in archive.entries().context("Failed to read tar archive")? {
        let mut entry = entry_res.context("Failed to read tar entry")?;
        let entry_type = entry.header().entry_type();
        let path = entry.path().context("Invalid path in tar archive")?;

        let mut normal_components = Vec::new();
        for comp in path.components() {
            match comp {
                Component::CurDir => {}
                Component::Normal(part) => normal_components.push(part),
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    bail!("Archive contains unsafe path: {}", path.display());
                }
            }
        }

        if entry_type.is_dir() && normal_components.is_empty() {
            continue;
        }
        if entry_type.is_symlink() || entry_type.is_hard_link() {
            bail!(
                "Archive contains forbidden link entry: {}",
                path.display()
            );
        }
        if !entry_type.is_file() {
            bail!(
                "Archive contains unexpected non-file entry ({entry_type:?}): {}",
                path.display()
            );
        }
        if normal_components.len() != 1 || normal_components[0] != "pt-remote-host" {
            bail!(
                "Archive contains unexpected file entry: {}",
                path.display()
            );
        }
        if extracted.is_some() {
            bail!("Archive contains multiple pt-remote-host entries");
        }

        let mut buf = Vec::new();
        entry
            .by_ref()
            .take((MAX_EXTRACTED_BINARY_BYTES as u64).saturating_add(1))
            .read_to_end(&mut buf)
            .context("Failed to extract pt-remote-host binary from archive")?;
        if buf.len() > MAX_EXTRACTED_BINARY_BYTES {
            bail!("Extracted pt-remote-host binary exceeds maximum allowed size");
        }
        if buf.is_empty() {
            bail!("Extracted pt-remote-host binary is empty");
        }
        extracted = Some(buf);
    }

    extracted.ok_or_else(|| anyhow!("Archive does not contain a pt-remote-host executable"))
}

#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ExeIdentity {
    dev: u64,
    ino: u64,
}

#[cfg(unix)]
fn capture_exe_identity(exe_path: &Path) -> Option<ExeIdentity> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::symlink_metadata(exe_path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    Some(ExeIdentity {
        dev: meta.dev(),
        ino: meta.ino(),
    })
}

fn install_binary_atomically_checked(
    exe_path: &Path,
    binary_bytes: &[u8],
    #[cfg(unix)] expected_identity: Option<ExeIdentity>,
) -> Result<()> {
    let parent = exe_path.parent().ok_or_else(|| {
        anyhow!(
            "Executable path {} has no parent directory",
            exe_path.display()
        )
    })?;
    let file_name = exe_path.file_name().ok_or_else(|| {
        anyhow!(
            "Executable path {} has no file name",
            exe_path.display()
        )
    })?;

    // Serialize binary replacement per executable path using an exclusive sidecar lock.
    let mut lock_name = file_name.to_os_string();
    lock_name.push(".update.lock");
    let lock_path = parent.join(lock_name);
    if let Ok(meta) = fs::symlink_metadata(&lock_path) {
        if meta.file_type().is_symlink() || !meta.is_file() {
            bail!(
                "Update lock path {} must be a regular file",
                lock_path.display()
            );
        }
    }
    let mut lock_opts = fs::OpenOptions::new();
    lock_opts.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        lock_opts.mode(0o600);
        lock_opts.custom_flags(libc::O_NOFOLLOW);
    }
    let lock_file = lock_opts
        .open(&lock_path)
        .with_context(|| format!("Failed to open update lock {}", lock_path.display()))?;
    match lock_file.try_lock() {
        Ok(()) => {}
        Err(fs::TryLockError::WouldBlock) => {
            bail!(
                "Another update installation is already in progress for {}",
                exe_path.display()
            );
        }
        Err(fs::TryLockError::Error(e)) => {
            return Err(e)
                .with_context(|| format!("Failed to lock {}", lock_path.display()));
        }
    }

    let tmp_path = parent.join(format!(
        ".pt-remote-host.update.{}.tmp",
        uuid::Uuid::new_v4()
    ));
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o755);
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let mut tmp_file = opts.open(&tmp_path).with_context(|| {
        format!(
            "Failed to create temporary update file {}",
            tmp_path.display()
        )
    })?;

    if let Err(err) = tmp_file
        .write_all(binary_bytes)
        .and_then(|()| tmp_file.sync_all())
    {
        drop(tmp_file);
        let _ = fs::remove_file(&tmp_path);
        return Err(err).with_context(|| {
            format!(
                "Failed to write temporary update file {}",
                tmp_path.display()
            )
        });
    }
    // Revalidate executable identity immediately before backup/rename while holding the lock,
    // failing closed if the binary was replaced externally during download/staging/sync.
    #[cfg(unix)]
    {
        let expected = expected_identity.ok_or_else(|| {
            let _ = fs::remove_file(&tmp_path);
            anyhow!(
                "Missing initial executable identity for {}; refusing to overwrite",
                exe_path.display()
            )
        })?;
        let current = capture_exe_identity(exe_path).ok_or_else(|| {
            let _ = fs::remove_file(&tmp_path);
            anyhow!(
                "Executable {} no longer exists or became a symlink; aborting update",
                exe_path.display()
            )
        })?;
        if current != expected {
            let _ = fs::remove_file(&tmp_path);
            bail!(
                "Executable {} was modified or replaced externally while update was staged; refusing to overwrite",
                exe_path.display()
            );
        }
    }
    drop(tmp_file);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o755)) {
            let _ = fs::remove_file(&tmp_path);
            return Err(err).with_context(|| {
                format!(
                    "Failed to set executable permissions on {}",
                    tmp_path.display()
                )
            });
        }
    }

    // Preserve the previous binary as `<exe>.prev` before swapping into place.
    let mut prev_name = file_name.to_os_string();
    prev_name.push(".prev");
    let prev_path = parent.join(prev_name);
    if exe_path.exists() {
        match fs::remove_file(&prev_path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                let _ = fs::remove_file(&tmp_path);
                return Err(e).with_context(|| {
                    format!(
                        "Failed to replace previous backup {}",
                        prev_path.display()
                    )
                });
            }
        }
        if let Err(link_err) = fs::hard_link(exe_path, &prev_path) {
            if let Err(copy_err) = fs::copy(exe_path, &prev_path) {
                let _ = fs::remove_file(&tmp_path);
                return Err(copy_err).with_context(|| {
                    format!(
                        "Failed to back up {} to {} (hard_link failed: {link_err})",
                        exe_path.display(),
                        prev_path.display()
                    )
                });
            }
        }
    }

    if let Err(err) = fs::rename(&tmp_path, exe_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err).with_context(|| {
            format!(
                "Failed to atomically rename {} into {}",
                tmp_path.display(),
                exe_path.display()
            )
        });
    }

    #[cfg(unix)]
    if let Ok(dir) = fs::File::open(parent) {
        let _ = dir.sync_all();
    }

    Ok(())
}

#[derive(Debug, Deserialize)]
struct ReleaseManifest {
    version: String,
    #[serde(default)]
    platforms: std::collections::HashMap<String, PlatformEntry>,
}

#[derive(Debug, Deserialize)]
struct PlatformEntry {
    url: String,
    signature: String,
    #[serde(default)]
    ml_dsa_65_signature: Option<String>,
}

#[derive(Debug, Clone)]
struct PendingUpdate {
    version: String,
    url: String,
    minisign_signature: String,
    mldsa65_signature: String,
}

#[derive(Debug, Clone)]
pub struct UpdaterConfig {
    pub current_version: String,
    pub commit_sha: Option<String>,
    pub availability: Result<PathBuf, String>,
    pub endpoint: String,
    pub target: Option<String>,
    pub minisign_pubkey_b64: String,
    pub mldsa65_pubkey_b64: String,
}

impl UpdaterConfig {
    pub fn from_runtime(service_mode: bool) -> Self {
        let (endpoint, has_override) = effective_update_endpoint();
        let exe_path = std::env::current_exe().ok();
        let availability = evaluate_updater_availability(
            service_mode,
            cfg!(debug_assertions),
            updater_disabled_by_env(),
            has_override,
            exe_path.as_deref(),
        );
        Self {
            current_version: current_version(),
            commit_sha: embedded_commit_sha(),
            availability,
            endpoint,
            target: current_platform_target().map(str::to_string),
            minisign_pubkey_b64: embedded_minisign_pubkey_b64().to_string(),
            mldsa65_pubkey_b64: embedded_mldsa_pubkey_b64().to_string(),
        }
    }
}

#[derive(Debug)]
struct UpdaterStateMachine {
    snapshot: UpdateStateSnapshot,
    exe_path: Option<PathBuf>,
    check_in_flight: bool,
    check_generation: u64,
    active_check_gen: Option<u64>,
    install_in_flight: bool,
    ready_to_install: bool,
    last_emitted_percent: Option<u8>,
    last_emitted_bytes: u64,
}

impl UpdaterStateMachine {
    fn new(
        current_version: String,
        commit_sha: Option<String>,
        availability: Result<PathBuf, String>,
    ) -> Self {
        let (status, disabled_reason, exe_path) = match availability {
            Ok(exe) => (UpdateStatus::Idle, None, Some(exe)),
            Err(reason) => (UpdateStatus::Disabled, Some(reason), None),
        };
        Self {
            snapshot: UpdateStateSnapshot {
                state_revision: 1,
                current_version,
                commit_sha,
                status,
                disabled_reason,
                target_version: None,
                progress_percent: None,
                downloaded_bytes: None,
                total_bytes: None,
                error: None,
            },
            exe_path,
            check_in_flight: false,
            check_generation: 0,
            active_check_gen: None,
            install_in_flight: false,
            ready_to_install: false,
            last_emitted_percent: None,
            last_emitted_bytes: 0,
        }
    }

    fn bump_revision(&mut self) {
        self.snapshot.state_revision = self.snapshot.state_revision.saturating_add(1);
    }

    fn snapshot(&self) -> UpdateStateSnapshot {
        self.snapshot.clone()
    }

    fn is_enabled(&self) -> bool {
        self.exe_path.is_some()
    }

    fn exe_path(&self) -> Option<PathBuf> {
        self.exe_path.clone()
    }

    fn begin_check(&mut self, quiet: bool) -> Option<(u64, UpdateStateSnapshot)> {
        if !self.is_enabled() || self.check_in_flight || self.install_in_flight {
            return None;
        }
        self.check_in_flight = true;
        self.check_generation = self.check_generation.saturating_add(1);
        let check_gen = self.check_generation;
        self.active_check_gen = Some(check_gen);
        if !quiet {
            self.snapshot.status = UpdateStatus::Checking;
            self.snapshot.error = None;
            self.snapshot.progress_percent = None;
            self.snapshot.downloaded_bytes = None;
            self.snapshot.total_bytes = None;
            self.bump_revision();
        }
        Some((check_gen, self.snapshot.clone()))
    }

    fn finish_check_available(
        &mut self,
        check_gen: u64,
        target_version: String,
    ) -> Option<UpdateStateSnapshot> {
        if self.install_in_flight || self.active_check_gen != Some(check_gen) {
            return None;
        }
        self.check_in_flight = false;
        self.active_check_gen = None;
        self.snapshot.status = UpdateStatus::Available;
        self.snapshot.target_version = Some(target_version);
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        self.bump_revision();
        Some(self.snapshot.clone())
    }

    fn finish_check_up_to_date(&mut self, check_gen: u64) -> Option<UpdateStateSnapshot> {
        if self.install_in_flight || self.active_check_gen != Some(check_gen) {
            return None;
        }
        self.check_in_flight = false;
        self.active_check_gen = None;
        self.snapshot.status = UpdateStatus::Idle;
        self.snapshot.target_version = None;
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        self.bump_revision();
        Some(self.snapshot.clone())
    }

    fn finish_check_error(
        &mut self,
        check_gen: u64,
        quiet: bool,
        message: String,
    ) -> Option<UpdateStateSnapshot> {
        if self.install_in_flight || self.active_check_gen != Some(check_gen) {
            return None;
        }
        self.check_in_flight = false;
        self.active_check_gen = None;
        if quiet {
            return None;
        }
        self.snapshot.status = UpdateStatus::Error;
        self.snapshot.error = Some(message);
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.bump_revision();
        Some(self.snapshot.clone())
    }

    fn begin_install(&mut self) -> Result<Option<UpdateStateSnapshot>, RpcError> {
        if !self.is_enabled() {
            return Err(updater_rpc_error(
                "updater_disabled",
                "Updates are disabled in this build.",
            ));
        }
        if self.install_in_flight {
            return Ok(None);
        }
        self.check_in_flight = false;
        self.active_check_gen = None;
        self.check_generation = self.check_generation.saturating_add(1);

        self.install_in_flight = true;
        self.ready_to_install = false;
        self.last_emitted_percent = Some(0);
        self.last_emitted_bytes = 0;
        self.snapshot.status = UpdateStatus::Downloading;
        self.snapshot.progress_percent = Some(0);
        self.snapshot.downloaded_bytes = Some(0);
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        self.bump_revision();
        Ok(Some(self.snapshot.clone()))
    }

    fn record_download_progress(
        &mut self,
        downloaded: u64,
        total: Option<u64>,
    ) -> Option<UpdateStateSnapshot> {
        if !self.install_in_flight
            || self.ready_to_install
            || self.snapshot.status != UpdateStatus::Downloading
        {
            return None;
        }
        let pct = compute_progress_percent(downloaded, total);
        self.snapshot.downloaded_bytes = Some(downloaded);
        self.snapshot.total_bytes = total;
        self.snapshot.progress_percent = pct;

        let percent_changed = pct != self.last_emitted_percent;
        let bytes_stepped =
            downloaded.saturating_sub(self.last_emitted_bytes) >= PROGRESS_EMIT_BYTE_STEP;
        if percent_changed || bytes_stepped {
            self.last_emitted_percent = pct;
            self.last_emitted_bytes = downloaded;
            self.bump_revision();
            return Some(self.snapshot.clone());
        }
        None
    }

    fn set_install_target(&mut self, target_version: String) -> Option<UpdateStateSnapshot> {
        if !self.install_in_flight || self.snapshot.status != UpdateStatus::Downloading {
            return None;
        }
        if self.snapshot.target_version.as_deref() == Some(target_version.as_str()) {
            return None;
        }
        self.snapshot.target_version = Some(target_version);
        self.bump_revision();
        Some(self.snapshot.clone())
    }

    fn enter_ready_to_install(&mut self, target_version: String) -> Option<UpdateStateSnapshot> {
        if !self.install_in_flight || self.snapshot.status != UpdateStatus::Downloading {
            return None;
        }
        self.ready_to_install = true;
        self.snapshot.status = UpdateStatus::ReadyToInstall;
        self.snapshot.target_version = Some(target_version);
        self.snapshot.progress_percent = Some(100);
        self.snapshot.error = None;
        self.bump_revision();
        Some(self.snapshot.clone())
    }

    fn begin_commit_install(&mut self) -> Result<UpdateStateSnapshot, RpcError> {
        if !self.is_enabled() {
            return Err(updater_rpc_error(
                "updater_disabled",
                "Updates are disabled in this build.",
            ));
        }
        if self.snapshot.status == UpdateStatus::Installing {
            return Err(updater_rpc_error(
                "update_install_in_progress",
                "An update install is already in progress.",
            ));
        }
        if !self.ready_to_install || self.snapshot.status != UpdateStatus::ReadyToInstall {
            return Err(updater_rpc_error(
                "update_not_ready",
                "No downloaded update is ready to install.",
            ));
        }
        self.ready_to_install = false;
        self.snapshot.status = UpdateStatus::Installing;
        self.snapshot.progress_percent = Some(100);
        self.snapshot.error = None;
        self.bump_revision();
        Ok(self.snapshot.clone())
    }

    fn abort_ready_install(&mut self, has_pending_update: bool) -> Option<UpdateStateSnapshot> {
        if !self.ready_to_install || self.snapshot.status != UpdateStatus::ReadyToInstall {
            return None;
        }
        self.install_in_flight = false;
        self.ready_to_install = false;
        self.last_emitted_percent = None;
        self.last_emitted_bytes = 0;
        if has_pending_update && self.snapshot.target_version.is_some() {
            self.snapshot.status = UpdateStatus::Available;
        } else {
            self.snapshot.status = UpdateStatus::Idle;
            self.snapshot.target_version = None;
        }
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        self.bump_revision();
        Some(self.snapshot.clone())
    }

    fn fail_install(&mut self, message: String) -> UpdateStateSnapshot {
        self.install_in_flight = false;
        self.ready_to_install = false;
        self.last_emitted_percent = None;
        self.last_emitted_bytes = 0;
        self.snapshot.status = UpdateStatus::Error;
        self.snapshot.error = Some(message);
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.bump_revision();
        self.snapshot.clone()
    }

    fn cancel_install_no_update(&mut self) -> UpdateStateSnapshot {
        self.install_in_flight = false;
        self.ready_to_install = false;
        self.last_emitted_percent = None;
        self.last_emitted_bytes = 0;
        self.snapshot.status = UpdateStatus::Idle;
        self.snapshot.target_version = None;
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        self.bump_revision();
        self.snapshot.clone()
    }
}

struct StagedBinary {
    binary_bytes: Vec<u8>,
    exe_path: PathBuf,
}

struct UpdaterInner {
    machine: UpdaterStateMachine,
    pending_update: Option<PendingUpdate>,
    staged_binary: Option<StagedBinary>,
    restart_armed: bool,
    restart_triggered: bool,
}

pub struct RemoteUpdater {
    config: UpdaterConfig,
    #[cfg(unix)]
    initial_exe_identity: Option<ExeIdentity>,
    inner: Mutex<UpdaterInner>,
    emit_state: Arc<dyn Fn(UpdateStateSnapshot) + Send + Sync>,
    on_restart: Arc<dyn Fn() + Send + Sync>,
}

impl RemoteUpdater {
    pub fn new(
        service_mode: bool,
        emit_state: Arc<dyn Fn(UpdateStateSnapshot) + Send + Sync>,
        shutdown_tx: tokio::sync::watch::Sender<bool>,
    ) -> Arc<Self> {
        Self::with_config(
            UpdaterConfig::from_runtime(service_mode),
            emit_state,
            Arc::new(move || {
                let _ = shutdown_tx.send_replace(true);
            }),
        )
    }

    pub fn with_config(
        mut config: UpdaterConfig,
        emit_state: Arc<dyn Fn(UpdateStateSnapshot) + Send + Sync>,
        on_restart: Arc<dyn Fn() + Send + Sync>,
    ) -> Arc<Self> {
        #[cfg(unix)]
        let initial_exe_identity = match &config.availability {
            Ok(p) => match capture_exe_identity(p) {
                Some(id) => Some(id),
                None => {
                    config.availability =
                        Err("executable identity could not be verified".to_string());
                    None
                }
            },
            Err(_) => None,
        };
        let machine = UpdaterStateMachine::new(
            config.current_version.clone(),
            config.commit_sha.clone(),
            config.availability.clone(),
        );
        Arc::new(Self {
            config,
            #[cfg(unix)]
            initial_exe_identity,
            inner: Mutex::new(UpdaterInner {
                machine,
                pending_update: None,
                staged_binary: None,
                restart_armed: false,
                restart_triggered: false,
            }),
            emit_state,
            on_restart,
        })
    }

    fn trigger_restart_once(&self) {
        let should_fire = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            if guard.restart_armed && !guard.restart_triggered {
                guard.restart_triggered = true;
                true
            } else {
                false
            }
        };
        if should_fire {
            (self.on_restart)();
        }
    }

    /// Called by the WebSocket bridge immediately after the `commit_update_install` response
    /// frame has been written to the client socket.
    pub fn notify_commit_reply_sent(&self) {
        self.trigger_restart_once();
    }

    fn custom_endpoint_host(&self) -> Option<String> {
        if self.config.endpoint == DEFAULT_UPDATE_ENDPOINT {
            return None;
        }
        url::Url::parse(&self.config.endpoint)
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
    }

    pub fn is_enabled(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .machine
            .is_enabled()
    }

    pub fn get_state(&self) -> UpdateStateSnapshot {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .machine
            .snapshot()
    }

    pub fn start_background_checks(self: &Arc<Self>) {
        if !self.is_enabled() {
            return;
        }
        let updater = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(INITIAL_BACKGROUND_CHECK_DELAY).await;
            updater.run_check_async(true).await;
            let mut interval = tokio::time::interval(PERIODIC_BACKGROUND_CHECK_INTERVAL);
            interval.tick().await;
            loop {
                interval.tick().await;
                updater.run_check_async(true).await;
            }
        });
    }

    pub fn check_for_update(self: &Arc<Self>) -> Result<UpdateStateSnapshot, RpcError> {
        let started = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            if !guard.machine.is_enabled() {
                return Ok(guard.machine.snapshot());
            }
            match guard.machine.begin_check(false) {
                Some(pair) => Some(pair),
                None => return Ok(guard.machine.snapshot()),
            }
        };
        if let Some((check_gen, snap)) = started {
            (self.emit_state)(snap.clone());
            let updater = Arc::clone(self);
            tokio::spawn(async move {
                updater.finish_check_task(check_gen, false).await;
            });
            return Ok(snap);
        }
        Ok(self.get_state())
    }

    async fn run_check_async(self: &Arc<Self>, quiet: bool) {
        let started = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.machine.begin_check(quiet).map(|(gen, _)| gen)
        };
        if let Some(check_gen) = started {
            self.finish_check_task(check_gen, quiet).await;
        }
    }

    async fn fetch_pending_update(&self) -> Result<Option<PendingUpdate>> {
        let target = self
            .config
            .target
            .as_deref()
            .ok_or_else(|| anyhow!("Unsupported platform for remote host updates"))?;
        let custom_host = self.custom_endpoint_host();
        let endpoint =
            validate_update_url_with_allowed_host(&self.config.endpoint, custom_host.as_deref())?;
        let client = build_http_client(custom_host)?;
        let resp = client
            .get(endpoint)
            .send()
            .await
            .context("Failed to fetch update manifest")?
            .error_for_status()
            .context("Update manifest request returned error status")?;

        if let Some(len) = resp.content_length() {
            if len > MAX_MANIFEST_BYTES as u64 {
                bail!("Update manifest exceeds maximum allowed size ({len} bytes)");
            }
        }
        let mut body = Vec::new();
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.context("Failed reading update manifest")?;
            if body.len().saturating_add(chunk.len()) > MAX_MANIFEST_BYTES {
                bail!("Update manifest exceeds maximum allowed size");
            }
            body.extend_from_slice(&chunk);
        }

        let manifest: ReleaseManifest =
            serde_json::from_slice(&body).context("Failed to parse remote-host-latest.json")?;
        let candidate_version = manifest.version.trim().to_string();
        if !is_newer_version(&self.config.current_version, &candidate_version)? {
            return Ok(None);
        }

        let Some(entry) = manifest.platforms.get(target) else {
            return Ok(None);
        };
        let custom_host = self.custom_endpoint_host();
        let download_url =
            validate_update_url_with_allowed_host(entry.url.trim(), custom_host.as_deref())?;
        let minisign_signature = entry.signature.trim().to_string();
        if minisign_signature.is_empty() {
            bail!("Update manifest is missing minisign signature for {target}");
        }
        let mldsa65_signature = entry
            .ml_dsa_65_signature
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                anyhow!("Update manifest is missing required ml_dsa_65_signature for {target}")
            })?
            .to_string();

        Ok(Some(PendingUpdate {
            version: candidate_version,
            url: download_url.to_string(),
            minisign_signature,
            mldsa65_signature,
        }))
    }

    async fn finish_check_task(self: &Arc<Self>, check_gen: u64, quiet: bool) {
        let check_result = self.fetch_pending_update().await;
        let emit_snap = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            match check_result {
                Ok(Some(update)) => {
                    let version = update.version.clone();
                    if let Some(snap) = guard.machine.finish_check_available(check_gen, version) {
                        guard.pending_update = Some(update);
                        Some(snap)
                    } else {
                        None
                    }
                }
                Ok(None) => {
                    if let Some(snap) = guard.machine.finish_check_up_to_date(check_gen) {
                        guard.pending_update = None;
                        Some(snap)
                    } else {
                        None
                    }
                }
                Err(err) => guard
                    .machine
                    .finish_check_error(check_gen, quiet, format!("{err:#}")),
            }
        };
        if let Some(snap) = emit_snap {
            (self.emit_state)(snap);
        }
    }

    pub fn install_update(self: &Arc<Self>) -> Result<UpdateStateSnapshot, RpcError> {
        let started = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.machine.begin_install()?
        };
        let Some(snap) = started else {
            return Ok(self.get_state());
        };
        (self.emit_state)(snap.clone());
        let updater = Arc::clone(self);
        tokio::spawn(async move {
            updater.run_download_and_verify_task().await;
        });
        Ok(snap)
    }

    async fn download_archive(&self, pending: &PendingUpdate) -> Result<Vec<u8>> {
        let custom_host = self.custom_endpoint_host();
        let url = validate_update_url_with_allowed_host(&pending.url, custom_host.as_deref())?;
        let client = build_http_client(custom_host)?;
        let resp = client
            .get(url)
            .send()
            .await
            .context("Failed to download update archive")?
            .error_for_status()
            .context("Update archive download returned error status")?;

        let total_bytes = resp.content_length();
        if let Some(len) = total_bytes {
            if len > MAX_ARCHIVE_BYTES as u64 {
                bail!(
                    "Update archive exceeds maximum allowed size ({len} bytes > {MAX_ARCHIVE_BYTES})"
                );
            }
        }

        let mut buf = Vec::with_capacity(
            total_bytes
                .and_then(|n| usize::try_from(n).ok())
                .map(|n| n.min(MAX_ARCHIVE_BYTES))
                .unwrap_or(0),
        );
        let mut downloaded: u64 = 0;
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.context("Failed while streaming update archive")?;
            if buf.len().saturating_add(chunk.len()) > MAX_ARCHIVE_BYTES {
                bail!("Update archive exceeds maximum allowed size ({MAX_ARCHIVE_BYTES} bytes)");
            }
            buf.extend_from_slice(&chunk);
            downloaded = downloaded.saturating_add(chunk.len() as u64);
            let emit_snap = {
                let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                guard
                    .machine
                    .record_download_progress(downloaded, total_bytes)
            };
            if let Some(snap) = emit_snap {
                (self.emit_state)(snap);
            }
        }
        Ok(buf)
    }

    async fn run_download_and_verify_task(self: &Arc<Self>) {
        let (pending, exe_path) = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.staged_binary = None;
            (guard.pending_update.clone(), guard.machine.exe_path())
        };

        let Some(exe_path) = exe_path else {
            let snap = {
                let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                guard
                    .machine
                    .fail_install("Updates are disabled in this build.".to_string())
            };
            (self.emit_state)(snap);
            return;
        };

        let pending = match pending {
            Some(p) => p,
            None => match self.fetch_pending_update().await {
                Ok(Some(p)) => p,
                Ok(None) => {
                    let snap = {
                        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                        guard.pending_update = None;
                        guard.machine.cancel_install_no_update()
                    };
                    (self.emit_state)(snap);
                    return;
                }
                Err(err) => {
                    let snap = {
                        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                        guard.machine.fail_install(format!("{err:#}"))
                    };
                    (self.emit_state)(snap);
                    return;
                }
            },
        };

        let target_snap = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.pending_update = Some(pending.clone());
            guard.machine.set_install_target(pending.version.clone())
        };
        if let Some(snap) = target_snap {
            (self.emit_state)(snap);
        }

        let archive_bytes = match self.download_archive(&pending).await {
            Ok(bytes) => bytes,
            Err(err) => {
                let snap = {
                    let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                    guard.pending_update = Some(pending);
                    guard.machine.fail_install(format!("{err:#}"))
                };
                (self.emit_state)(snap);
                return;
            }
        };

        // Re-check SemVer monotonicity right before signature verification.
        if let Err(err) = is_newer_version(&self.config.current_version, &pending.version)
            .and_then(|newer| {
                if newer {
                    Ok(())
                } else {
                    Err(anyhow!(
                        "Refusing non-newer update version {}",
                        pending.version
                    ))
                }
            })
        {
            let snap = {
                let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                guard.pending_update = None;
                guard.machine.fail_install(format!("{err:#}"))
            };
            (self.emit_state)(snap);
            return;
        }

        // Verify BOTH minisign Ed25519 AND FIPS 204 ML-DSA-65 signatures before extraction.
        if let Err(err) = verify_minisign_signature(
            &self.config.minisign_pubkey_b64,
            &pending.version,
            &archive_bytes,
            &pending.minisign_signature,
        ) {
            let snap = {
                let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                guard.pending_update = Some(pending);
                guard.machine.fail_install(format!("{err:#}"))
            };
            (self.emit_state)(snap);
            return;
        }

        if let Err(err) = verify_mldsa65_signature(
            &self.config.mldsa65_pubkey_b64,
            &pending.version,
            &archive_bytes,
            &pending.mldsa65_signature,
        ) {
            let snap = {
                let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                guard.pending_update = Some(pending);
                guard
                    .machine
                    .fail_install(format!("ML-DSA-65 signature verification failed: {err:#}"))
            };
            (self.emit_state)(snap);
            return;
        }

        let binary_bytes = match extract_remote_host_binary(&archive_bytes) {
            Ok(bytes) => bytes,
            Err(err) => {
                let snap = {
                    let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                    guard.pending_update = Some(pending);
                    guard.machine.fail_install(format!("{err:#}"))
                };
                (self.emit_state)(snap);
                return;
            }
        };

        let ready_snap = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            let snap = guard.machine.enter_ready_to_install(pending.version.clone());
            if snap.is_some() {
                guard.pending_update = Some(pending);
                guard.staged_binary = Some(StagedBinary {
                    binary_bytes,
                    exe_path,
                });
            }
            snap
        };
        if let Some(snap) = ready_snap {
            (self.emit_state)(snap);
        }
    }

    pub fn commit_update_install(self: &Arc<Self>) -> Result<UpdateStateSnapshot, RpcError> {
        let (installing_snap, staged) = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            if guard.machine.snapshot().status != UpdateStatus::ReadyToInstall {
                let _ = guard.machine.begin_commit_install()?;
                unreachable!("begin_commit_install must error when status is not ReadyToInstall");
            }
            if guard.staged_binary.is_none() {
                let err_snap = guard
                    .machine
                    .fail_install("Downloaded update payload is no longer staged.".to_string());
                drop(guard);
                (self.emit_state)(err_snap.clone());
                return Ok(err_snap);
            }
            let snap = guard.machine.begin_commit_install()?;
            let staged = guard.staged_binary.take().expect("checked above");
            (snap, staged)
        };

        (self.emit_state)(installing_snap.clone());

        if let Err(err) = install_binary_atomically_checked(
            &staged.exe_path,
            &staged.binary_bytes,
            #[cfg(unix)]
            self.initial_exe_identity,
        ) {
            let err_snap = {
                let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                guard.machine.fail_install(format!("{err:#}"))
            };
            (self.emit_state)(err_snap.clone());
            return Ok(err_snap);
        }

        {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.pending_update = None;
            guard.restart_armed = true;
        }
        // Bounded fallback in case the client disconnects before the bridge flushes the reply.
        let updater = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(RESTART_FALLBACK_DELAY).await;
            updater.trigger_restart_once();
        });

        Ok(installing_snap)
    }

    pub fn abort_update_install(
        self: &Arc<Self>,
        _reason: Option<String>,
    ) -> Result<UpdateStateSnapshot, RpcError> {
        let aborted = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            if !guard.machine.is_enabled() {
                return Err(updater_rpc_error(
                    "updater_disabled",
                    "Updates are disabled in this build.",
                ));
            }
            let has_pending = guard.pending_update.is_some();
            let snap = guard.machine.abort_ready_install(has_pending);
            if snap.is_some() {
                guard.staged_binary = None;
            }
            snap.unwrap_or_else(|| guard.machine.snapshot())
        };
        (self.emit_state)(aborted.clone());
        Ok(aborted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Router};
    use flate2::{write::GzEncoder, Compression};
    use ml_dsa::{Generate, Keypair, SigningKey};
    use ring::{
        rand::SystemRandom,
        signature::{Ed25519KeyPair, KeyPair},
    };
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::net::TcpListener;

    fn make_test_minisign_keypair() -> (Ed25519KeyPair, [u8; 8], String) {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let kp = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let key_id: [u8; 8] = [0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef];
        let mut raw_pub = Vec::with_capacity(42);
        raw_pub.extend_from_slice(b"Ed");
        raw_pub.extend_from_slice(&key_id);
        raw_pub.extend_from_slice(kp.public_key().as_ref());
        let pub_line = BASE64.encode(&raw_pub);
        let pub_text = format!("untrusted comment: minisign public key: EFCDAB8967452301\n{pub_line}\n");
        let pub_b64 = BASE64.encode(pub_text.as_bytes());
        (kp, key_id, pub_b64)
    }

    fn sign_test_minisign(
        kp: &Ed25519KeyPair,
        key_id: [u8; 8],
        archive_bytes: &[u8],
        trusted_comment: &str,
    ) -> String {
        let sig = kp.sign(archive_bytes);
        let mut raw_sig = Vec::with_capacity(74);
        raw_sig.extend_from_slice(b"Ed");
        raw_sig.extend_from_slice(&key_id);
        raw_sig.extend_from_slice(sig.as_ref());

        let mut global_payload = Vec::with_capacity(64 + trusted_comment.len());
        global_payload.extend_from_slice(sig.as_ref());
        global_payload.extend_from_slice(trusted_comment.as_bytes());
        let global_sig = kp.sign(&global_payload);

        let sig_text = format!(
            "untrusted comment: signature from test key\n{}\ntrusted comment: {trusted_comment}\n{}\n",
            BASE64.encode(&raw_sig),
            BASE64.encode(global_sig.as_ref()),
        );
        BASE64.encode(sig_text.as_bytes())
    }

    fn sign_test_mldsa(sk: &SigningKey<MlDsa65>, version: &str, archive_bytes: &[u8]) -> String {
        let payload = mldsa_signing_payload(version, archive_bytes);
        let sig = sk
            .expanded_key()
            .sign_deterministic(&payload, MLDSA_CONTEXT)
            .unwrap();
        BASE64.encode(sig.encode())
    }

    fn build_tar_gz(entries: &[(&str, tar::EntryType, &[u8], Option<&str>)]) -> Vec<u8> {
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        {
            let mut builder = tar::Builder::new(&mut gz);
            for &(name, entry_type, content, link_target) in entries {
                let mut header = tar::Header::new_gnu();
                header.set_entry_type(entry_type);
                header.set_size(if entry_type.is_file() {
                    content.len() as u64
                } else {
                    0
                });
                header.set_mode(0o755);
                if let Some(target) = link_target {
                    header.set_link_name(target).unwrap();
                }
                header.set_cksum();
                if entry_type.is_file() {
                    builder.append_data(&mut header, name, content).unwrap();
                } else {
                    builder.append_data(&mut header, name, std::io::empty()).unwrap();
                }
            }
            builder.finish().unwrap();
        }
        gz.finish().unwrap()
    }

    #[test]
    fn semver_comparison_rejects_downgrades_and_equal_versions() {
        assert!(is_newer_version("0.1.0", "0.1.1").unwrap());
        assert!(is_newer_version("0.1.9", "0.2.0").unwrap());
        assert!(is_newer_version("0.9.9", "1.0.0").unwrap());
        assert!(!is_newer_version("0.1.1", "0.1.1").unwrap());
        assert!(!is_newer_version("0.2.0", "0.1.9").unwrap());
        assert!(is_newer_version("0.1.0", "not-a-semver").is_err());
    }

    #[test]
    fn url_validation_enforces_https_except_loopback_in_tests() {
        assert!(validate_update_url("https://github.com/TimoFreiberg/polytome/releases/latest/download/remote-host-latest.json").is_ok());
        assert!(validate_update_url("http://example.com/remote-host-latest.json").is_err());
        assert!(validate_update_url("file:///tmp/remote-host-latest.json").is_err());
        assert!(validate_update_url("http://127.0.0.1:18080/remote-host-latest.json").is_ok());
    }

    #[test]
    fn minisign_and_mldsa65_verification_checks_tamper_version_and_key_id() {
        let (ms_kp, ms_key_id, ms_pub_b64) = make_test_minisign_keypair();
        let mldsa_sk = SigningKey::<MlDsa65>::generate();
        let mldsa_pub_b64 = BASE64.encode(mldsa_sk.verifying_key().encode());
        let archive = b"fake-tar-gz-archive-bytes";

        let ms_sig = sign_test_minisign(
            &ms_kp,
            ms_key_id,
            archive,
            "timestamp:1700000000\tversion:0.2.0",
        );
        let mldsa_sig = sign_test_mldsa(&mldsa_sk, "0.2.0", archive);

        // Valid signatures succeed
        verify_minisign_signature(&ms_pub_b64, "0.2.0", archive, &ms_sig).unwrap();
        verify_mldsa65_signature(&mldsa_pub_b64, "0.2.0", archive, &mldsa_sig).unwrap();

        // Tampered archive fails both
        assert!(verify_minisign_signature(&ms_pub_b64, "0.2.0", b"tampered", &ms_sig).is_err());
        assert!(verify_mldsa65_signature(&mldsa_pub_b64, "0.2.0", b"tampered", &mldsa_sig).is_err());

        // Wrong version in trusted comment / payload fails both
        assert!(verify_minisign_signature(&ms_pub_b64, "0.2.1", archive, &ms_sig).is_err());
        assert!(verify_mldsa65_signature(&mldsa_pub_b64, "0.2.1", archive, &mldsa_sig).is_err());

        // Wrong key ID fails minisign
        let wrong_key_id = [0xff; 8];
        let bad_key_sig = sign_test_minisign(
            &ms_kp,
            wrong_key_id,
            archive,
            "timestamp:1700000000\tversion:0.2.0",
        );
        assert!(verify_minisign_signature(&ms_pub_b64, "0.2.0", archive, &bad_key_sig).is_err());

        // All-zero public keys rejected
        let mut zero_ms = Vec::with_capacity(42);
        zero_ms.extend_from_slice(b"Ed");
        zero_ms.extend_from_slice(&ms_key_id);
        zero_ms.extend_from_slice(&[0u8; 32]);
        let zero_ms_b64 = BASE64.encode(
            format!("untrusted comment: zero\n{}\n", BASE64.encode(&zero_ms)).as_bytes(),
        );
        assert!(verify_minisign_signature(&zero_ms_b64, "0.2.0", archive, &ms_sig).is_err());
        let zero_mldsa = BASE64.encode(vec![0u8; 1952]);
        assert!(verify_mldsa65_signature(&zero_mldsa, "0.2.0", archive, &mldsa_sig).is_err());
    }

    #[test]
    fn archive_extraction_rejects_traversal_symlinks_and_unexpected_entries() {
        let good = build_tar_gz(&[("pt-remote-host", tar::EntryType::Regular, b"#!/bin/sh\n", None)]);
        assert_eq!(extract_remote_host_binary(&good).unwrap(), b"#!/bin/sh\n");

        // Path traversal (constructed via raw tar header bytes since tar::Builder rejects `..`)
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        {
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(tar::EntryType::Regular);
            header.set_size(4);
            header.set_mode(0o755);
            let name = b"../pt-remote-host";
            header.as_gnu_mut().unwrap().name[..name.len()].copy_from_slice(name);
            header.set_cksum();
            gz.write_all(header.as_bytes()).unwrap();
            let mut block = [0u8; 512];
            block[..4].copy_from_slice(b"evil");
            gz.write_all(&block).unwrap();
            gz.write_all(&[0u8; 1024]).unwrap();
        }
        let traversal = gz.finish().unwrap();
        assert!(extract_remote_host_binary(&traversal).is_err());

        // Symlink entry
        let symlink = build_tar_gz(&[(
            "pt-remote-host",
            tar::EntryType::Symlink,
            b"",
            Some("/bin/sh"),
        )]);
        assert!(extract_remote_host_binary(&symlink).is_err());

        // Unexpected extra file
        let extra = build_tar_gz(&[
            ("pt-remote-host", tar::EntryType::Regular, b"bin", None),
            ("extra-file", tar::EntryType::Regular, b"nope", None),
        ]);
        assert!(extract_remote_host_binary(&extra).is_err());

        // Empty archive
        let empty = build_tar_gz(&[]);
        assert!(extract_remote_host_binary(&empty).is_err());
    }

    #[tokio::test]
    async fn end_to_end_mock_http_check_download_verify_and_atomic_swap() {
        let tmp = tempfile::tempdir().unwrap();
        let exe_path = tmp.path().join("pt-remote-host");
        fs::write(&exe_path, b"old-binary-v0.1.0").unwrap();

        let new_binary = b"new-signed-binary-v0.2.0";
        let archive = build_tar_gz(&[("pt-remote-host", tar::EntryType::Regular, new_binary, None)]);

        let (ms_kp, ms_key_id, ms_pub_b64) = make_test_minisign_keypair();
        let mldsa_sk = SigningKey::<MlDsa65>::generate();
        let mldsa_pub_b64 = BASE64.encode(mldsa_sk.verifying_key().encode());

        let ms_sig = sign_test_minisign(
            &ms_kp,
            ms_key_id,
            &archive,
            "timestamp:1700000000\tversion:0.2.0",
        );
        let mldsa_sig = sign_test_mldsa(&mldsa_sk, "0.2.0", &archive);

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let target = current_platform_target().unwrap().to_string();
        let archive_url = format!("http://{addr}/pt-remote-host-{target}.tar.gz");
        let manifest = json!({
            "version": "0.2.0",
            "notes": "Test release",
            "pub_date": "2026-12-26T16:00:00Z",
            "platforms": {
                target.clone(): {
                    "url": archive_url,
                    "signature": ms_sig,
                    "ml_dsa_65_signature": mldsa_sig,
                }
            }
        });

        let archive_clone = archive.clone();
        let router = Router::new()
            .route(
                "/remote-host-latest.json",
                get(move || {
                    let body = manifest.to_string();
                    async move { body }
                }),
            )
            .route(
                &format!("/pt-remote-host-{target}.tar.gz"),
                get(move || {
                    let bytes = archive_clone.clone();
                    async move { bytes }
                }),
            );
        let server_task = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });

        let events = Arc::new(Mutex::new(Vec::<UpdateStateSnapshot>::new()));
        let events_sink = Arc::clone(&events);
        let restarted = Arc::new(AtomicBool::new(false));
        let restarted_flag = Arc::clone(&restarted);

        let updater = RemoteUpdater::with_config(
            UpdaterConfig {
                current_version: "0.1.0".to_string(),
                commit_sha: Some("abc1234".to_string()),
                availability: Ok(exe_path.clone()),
                endpoint: format!("http://{addr}/remote-host-latest.json"),
                target: Some(target),
                minisign_pubkey_b64: ms_pub_b64,
                mldsa65_pubkey_b64: mldsa_pub_b64,
            },
            Arc::new(move |snap| {
                events_sink.lock().unwrap().push(snap);
            }),
            Arc::new(move || {
                restarted_flag.store(true, Ordering::SeqCst);
            }),
        );

        let check_snap = updater.check_for_update().unwrap();
        assert_eq!(check_snap.status, UpdateStatus::Checking);

        // Wait for Available
        for _ in 0..50 {
            if updater.get_state().status == UpdateStatus::Available {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let avail = updater.get_state();
        assert_eq!(avail.status, UpdateStatus::Available, "state={avail:?}");
        assert_eq!(avail.target_version.as_deref(), Some("0.2.0"));

        // Download + verify
        let dl_snap = updater.install_update().unwrap();
        assert_eq!(dl_snap.status, UpdateStatus::Downloading);
        for _ in 0..50 {
            if updater.get_state().status == UpdateStatus::ReadyToInstall {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let ready = updater.get_state();
        assert_eq!(ready.status, UpdateStatus::ReadyToInstall, "state={ready:?}");

        // Commit atomic swap
        let commit_snap = updater.commit_update_install().unwrap();
        assert_eq!(commit_snap.status, UpdateStatus::Installing);
        assert_eq!(fs::read(&exe_path).unwrap(), new_binary);
        assert_eq!(
            fs::read(tmp.path().join("pt-remote-host.prev")).unwrap(),
            b"old-binary-v0.1.0"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&exe_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o755);
        }

        // Restart must not fire before the commit reply is flushed to the bridge socket.
        assert!(!restarted.load(Ordering::SeqCst));
        updater.notify_commit_reply_sent();
        assert!(restarted.load(Ordering::SeqCst));

        server_task.abort();
    }

    async fn wait_for_status(updater: &RemoteUpdater, expected: UpdateStatus) -> UpdateStateSnapshot {
        for _ in 0..100 {
            let snap = updater.get_state();
            if snap.status == expected {
                return snap;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!(
            "timed out waiting for status {:?}; current state={:?}",
            expected,
            updater.get_state()
        );
    }

    #[tokio::test]
    async fn abort_retains_manifest_and_recheck_updates_target_version() {
        let tmp = tempfile::tempdir().unwrap();
        let exe_path = tmp.path().join("pt-remote-host");
        fs::write(&exe_path, b"old-binary-v0.1.0").unwrap();

        let (ms_kp, ms_key_id, ms_pub_b64) = make_test_minisign_keypair();
        let mldsa_sk = SigningKey::<MlDsa65>::generate();
        let mldsa_pub_b64 = BASE64.encode(mldsa_sk.verifying_key().encode());

        let bin_a = b"signed-binary-v0.2.0";
        let archive_a = build_tar_gz(&[("pt-remote-host", tar::EntryType::Regular, bin_a, None)]);
        let ms_sig_a = sign_test_minisign(
            &ms_kp,
            ms_key_id,
            &archive_a,
            "timestamp:1700000001\tversion:0.2.0",
        );
        let mldsa_sig_a = sign_test_mldsa(&mldsa_sk, "0.2.0", &archive_a);

        let bin_b = b"signed-binary-v0.3.0";
        let archive_b = build_tar_gz(&[("pt-remote-host", tar::EntryType::Regular, bin_b, None)]);
        let ms_sig_b = sign_test_minisign(
            &ms_kp,
            ms_key_id,
            &archive_b,
            "timestamp:1700000002\tversion:0.3.0",
        );
        let mldsa_sig_b = sign_test_mldsa(&mldsa_sk, "0.3.0", &archive_b);

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let target = current_platform_target().unwrap().to_string();

        let manifest_a = json!({
            "version": "0.2.0",
            "platforms": {
                target.clone(): {
                    "url": format!("http://{addr}/release-0.2.0.tar.gz"),
                    "signature": ms_sig_a,
                    "ml_dsa_65_signature": mldsa_sig_a,
                }
            }
        })
        .to_string();
        let manifest_b = json!({
            "version": "0.3.0",
            "platforms": {
                target.clone(): {
                    "url": format!("http://{addr}/release-0.3.0.tar.gz"),
                    "signature": ms_sig_b,
                    "ml_dsa_65_signature": mldsa_sig_b,
                }
            }
        })
        .to_string();

        let active_manifest = Arc::new(Mutex::new(manifest_a));
        let manifest_for_route = Arc::clone(&active_manifest);
        let archive_a_clone = archive_a.clone();
        let archive_b_clone = archive_b.clone();
        let router = Router::new()
            .route(
                "/remote-host-latest.json",
                get(move || {
                    let body = manifest_for_route.lock().unwrap().clone();
                    async move { body }
                }),
            )
            .route(
                "/release-0.2.0.tar.gz",
                get(move || {
                    let bytes = archive_a_clone.clone();
                    async move { bytes }
                }),
            )
            .route(
                "/release-0.3.0.tar.gz",
                get(move || {
                    let bytes = archive_b_clone.clone();
                    async move { bytes }
                }),
            );
        let server_task = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });

        let updater = RemoteUpdater::with_config(
            UpdaterConfig {
                current_version: "0.1.0".to_string(),
                commit_sha: Some("abc1234".to_string()),
                availability: Ok(exe_path.clone()),
                endpoint: format!("http://{addr}/remote-host-latest.json"),
                target: Some(target),
                minisign_pubkey_b64: ms_pub_b64,
                mldsa65_pubkey_b64: mldsa_pub_b64,
            },
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );

        // 1. Check A -> download -> abort
        updater.check_for_update().unwrap();
        let avail_a = wait_for_status(&updater, UpdateStatus::Available).await;
        assert_eq!(avail_a.target_version.as_deref(), Some("0.2.0"));

        updater.install_update().unwrap();
        let ready_a = wait_for_status(&updater, UpdateStatus::ReadyToInstall).await;
        assert_eq!(ready_a.target_version.as_deref(), Some("0.2.0"));

        let aborted = updater.abort_update_install(Some("user_cancelled".into())).unwrap();
        assert_eq!(aborted.status, UpdateStatus::Available);
        assert_eq!(aborted.target_version.as_deref(), Some("0.2.0"));

        // 2. Upstream now publishes manifest B (0.3.0), but retrying without re-checking
        // must re-stage the retained manifest A matching the advertised target_version.
        *active_manifest.lock().unwrap() = manifest_b;

        updater.install_update().unwrap();
        let ready_retry = wait_for_status(&updater, UpdateStatus::ReadyToInstall).await;
        assert_eq!(ready_retry.target_version.as_deref(), Some("0.2.0"));

        // 3. Aborting and explicitly re-checking picks up B (0.3.0) and updates target_version.
        let aborted_again = updater.abort_update_install(None).unwrap();
        assert_eq!(aborted_again.status, UpdateStatus::Available);

        updater.check_for_update().unwrap();
        let avail_b = wait_for_status(&updater, UpdateStatus::Available).await;
        assert_eq!(avail_b.target_version.as_deref(), Some("0.3.0"));

        updater.install_update().unwrap();
        let ready_b = wait_for_status(&updater, UpdateStatus::ReadyToInstall).await;
        assert_eq!(ready_b.target_version.as_deref(), Some("0.3.0"));

        updater.commit_update_install().unwrap();
        assert_eq!(fs::read(&exe_path).unwrap(), bin_b);

        server_task.abort();
    }

    #[tokio::test]
    async fn direct_install_without_prior_check_populates_target_version() {
        let tmp = tempfile::tempdir().unwrap();
        let exe_path = tmp.path().join("pt-remote-host");
        fs::write(&exe_path, b"old-binary-v0.1.0").unwrap();

        let (ms_kp, ms_key_id, ms_pub_b64) = make_test_minisign_keypair();
        let mldsa_sk = SigningKey::<MlDsa65>::generate();
        let mldsa_pub_b64 = BASE64.encode(mldsa_sk.verifying_key().encode());

        let new_binary = b"direct-install-binary-v0.2.0";
        let archive = build_tar_gz(&[("pt-remote-host", tar::EntryType::Regular, new_binary, None)]);
        let ms_sig = sign_test_minisign(
            &ms_kp,
            ms_key_id,
            &archive,
            "timestamp:1700000003\tversion:0.2.0",
        );
        let mldsa_sig = sign_test_mldsa(&mldsa_sk, "0.2.0", &archive);

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let target = current_platform_target().unwrap().to_string();
        let manifest = json!({
            "version": "0.2.0",
            "platforms": {
                target.clone(): {
                    "url": format!("http://{addr}/pt-remote-host-{target}.tar.gz"),
                    "signature": ms_sig,
                    "ml_dsa_65_signature": mldsa_sig,
                }
            }
        })
        .to_string();

        let archive_clone = archive.clone();
        let router = Router::new()
            .route(
                "/remote-host-latest.json",
                get(move || {
                    let body = manifest.clone();
                    async move { body }
                }),
            )
            .route(
                &format!("/pt-remote-host-{target}.tar.gz"),
                get(move || {
                    let bytes = archive_clone.clone();
                    async move { bytes }
                }),
            );
        let server_task = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });

        let updater = RemoteUpdater::with_config(
            UpdaterConfig {
                current_version: "0.1.0".to_string(),
                commit_sha: Some("abc1234".to_string()),
                availability: Ok(exe_path),
                endpoint: format!("http://{addr}/remote-host-latest.json"),
                target: Some(target),
                minisign_pubkey_b64: ms_pub_b64,
                mldsa65_pubkey_b64: mldsa_pub_b64,
            },
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );

        assert_eq!(updater.get_state().status, UpdateStatus::Idle);
        assert_eq!(updater.get_state().target_version, None);

        updater.install_update().unwrap();
        let ready = wait_for_status(&updater, UpdateStatus::ReadyToInstall).await;
        assert_eq!(ready.target_version.as_deref(), Some("0.2.0"));

        server_task.abort();
    }

    #[tokio::test]
    async fn duplicate_commit_while_installing_errors_and_cannot_consume_restart_hook() {
        let tmp = tempfile::tempdir().unwrap();
        let exe_path = tmp.path().join("pt-remote-host");
        fs::write(&exe_path, b"old-binary-v0.1.0").unwrap();

        let (ms_kp, ms_key_id, ms_pub_b64) = make_test_minisign_keypair();
        let mldsa_sk = SigningKey::<MlDsa65>::generate();
        let mldsa_pub_b64 = BASE64.encode(mldsa_sk.verifying_key().encode());

        let new_binary = b"signed-binary-v0.2.0";
        let archive = build_tar_gz(&[("pt-remote-host", tar::EntryType::Regular, new_binary, None)]);
        let ms_sig = sign_test_minisign(
            &ms_kp,
            ms_key_id,
            &archive,
            "timestamp:1700000004\tversion:0.2.0",
        );
        let mldsa_sig = sign_test_mldsa(&mldsa_sk, "0.2.0", &archive);

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let target = current_platform_target().unwrap().to_string();
        let manifest = json!({
            "version": "0.2.0",
            "platforms": {
                target.clone(): {
                    "url": format!("http://{addr}/pt-remote-host-{target}.tar.gz"),
                    "signature": ms_sig,
                    "ml_dsa_65_signature": mldsa_sig,
                }
            }
        })
        .to_string();

        let archive_clone = archive.clone();
        let router = Router::new()
            .route(
                "/remote-host-latest.json",
                get(move || {
                    let body = manifest.clone();
                    async move { body }
                }),
            )
            .route(
                &format!("/pt-remote-host-{target}.tar.gz"),
                get(move || {
                    let bytes = archive_clone.clone();
                    async move { bytes }
                }),
            );
        let server_task = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });

        let restarted = Arc::new(AtomicBool::new(false));
        let restarted_flag = Arc::clone(&restarted);
        let updater = RemoteUpdater::with_config(
            UpdaterConfig {
                current_version: "0.1.0".to_string(),
                commit_sha: Some("abc1234".to_string()),
                availability: Ok(exe_path),
                endpoint: format!("http://{addr}/remote-host-latest.json"),
                target: Some(target),
                minisign_pubkey_b64: ms_pub_b64,
                mldsa65_pubkey_b64: mldsa_pub_b64,
            },
            Arc::new(|_| {}),
            Arc::new(move || {
                restarted_flag.store(true, Ordering::SeqCst);
            }),
        );

        updater.install_update().unwrap();
        wait_for_status(&updater, UpdateStatus::ReadyToInstall).await;

        // First commit performs the swap and arms restart, waiting for reply flush.
        let first = updater.commit_update_install().unwrap();
        assert_eq!(first.status, UpdateStatus::Installing);
        assert!(!restarted.load(Ordering::SeqCst));

        // Duplicate commit while Installing must fail with an explicit in-progress error
        // so a second socket receives ok=false and cannot trigger the restart hook early.
        let dup_err = updater
            .commit_update_install()
            .expect_err("duplicate commit while Installing must return an error");
        assert_eq!(dup_err.code, "update_install_in_progress");
        assert!(!restarted.load(Ordering::SeqCst));

        // Only when the initiating request's reply is flushed does restart fire.
        updater.notify_commit_reply_sent();
        assert!(restarted.load(Ordering::SeqCst));

        server_task.abort();
    }
}

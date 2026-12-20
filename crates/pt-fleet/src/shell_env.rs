//! Narrow interactive login-shell environment resolution for local Polytoken children.
//!
//! macOS Finder / Dock launches can lack credentials or variables exported by shell startup files
//! (`~/.zshrc`, `~/.config/fish/config.fish`, etc.). This module:
//! 1. Resolves the single trusted user `config.yaml` via [`crate::config_root`].
//! 2. Parses it with the same variable syntax and explicit env-name semantics as Polytoken
//!    (`$VAR`, `${VAR}`, `${VAR:-default}`, `$$`, `$(...)`, and `mcp_servers.*.pass_env`).
//! 3. Skips running any shell when nothing is missing from the inherited environment.
//! 4. When variables are missing, invokes the user's interactive login shell with a fixed command
//!    that runs an absolute Rust probe helper returning ONLY the requested exported names over a
//!    nonce-framed channel, with bounded runtime and output size and zero shell/config leakage.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::Value;
use tokio::io::AsyncReadExt;
use uuid::Uuid;

use crate::config_root::{
    resolve_polytoken_config_root_with_env, AmbientConfigEnv, ResolvedPolytokenConfig,
};
use crate::error::FleetError;

/// Hidden CLI flag recognized by `pt-tauri`, `pt-headless-host`, and `pt-env-probe`
/// to run the narrow environment probe helper.
pub const ENV_PROBE_ARG: &str = "__pt-env-probe";

/// Default maximum runtime for the interactive login shell probe.
pub const DEFAULT_SHELL_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// Default maximum stdout bytes read from the interactive login shell probe (256 KiB).
pub const DEFAULT_MAX_SHELL_PROBE_OUTPUT_BYTES: usize = 256 * 1024;

/// Maximum trusted `config.yaml` size we will read for env requirement discovery (1 MiB).
const MAX_CONFIG_FILE_BYTES: u64 = 1024 * 1024;

/// Fixed POSIX/zsh/bash command string — never interpolates config text or variable names.
const POSIX_PROBE_CMD: &str = r#"exec "$0" __pt-env-probe "$@""#;

/// Fixed fish command string — never interpolates config text or variable names.
const FISH_PROBE_CMD: &str = "exec $argv[1] __pt-env-probe $argv[2..-1]";

/// Exact uppercase environment variable names that must NEVER be overridden from a login shell.
const BLOCKED_EXACT_VARS: &[&str] = &[
    "PATH",
    "PATHEXT",
    "HOME",
    "SHELL",
    "USER",
    "LOGNAME",
    "PWD",
    "OLDPWD",
    "SHLVL",
    "_",
    "IFS",
    "CDPATH",
    "ENV",
    "BASH_ENV",
    "ZDOTDIR",
    "TMPDIR",
    "TEMP",
    "TMP",
];

/// Uppercase environment variable prefixes that must NEVER be overridden from a login shell.
const BLOCKED_PREFIXES: &[&str] = &["DYLD_", "LD_", "XDG_", "POLYTOKEN_", "PT_"];

/// Validate that `name` matches `^[A-Za-z_][A-Za-z0-9_]*$` and is reasonably bounded.
pub fn is_valid_env_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 256 {
        return false;
    }
    if !is_ident_start(bytes[0]) {
        return false;
    }
    bytes[1..].iter().all(|&b| is_ident_continue(b))
}

/// Return `true` if `name` is blocked from shell-derived overrides (executable lookup,
/// dynamic loader settings, or Polytome/Polytoken isolation paths).
pub fn is_blocked_env_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    if BLOCKED_EXACT_VARS.contains(&upper.as_str()) {
        return true;
    }
    BLOCKED_PREFIXES
        .iter()
        .any(|prefix| upper.starts_with(prefix))
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_ident_continue(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// Environment variable names discovered from a trusted user `config.yaml`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DiscoveredEnvRequirements {
    /// Required variables referenced via `$VAR` or `${VAR}` without a default.
    pub required: BTreeSet<String>,
    /// Explicit env-name fields such as `mcp_servers.<name>.pass_env`.
    pub explicit_pass_env: BTreeSet<String>,
    /// Optional variables referenced via `${VAR:-default}` (have a fallback, so do not
    /// trigger shell execution on their own and do not error when absent).
    pub optional_with_default: BTreeSet<String>,
}

impl DiscoveredEnvRequirements {
    /// All variables that should be queried from the login shell when missing from inherited env.
    pub fn queryable_names(&self) -> BTreeSet<String> {
        self.required
            .union(&self.explicit_pass_env)
            .cloned()
            .collect()
    }
}

/// Parse a Polytoken YAML config document and extract env variable requirements.
///
/// Mirrors Polytoken's `polytoken-config` substitution scanner (`$VAR`, `${VAR}`, `${VAR:-default}`,
/// `$$`, `$(...)`, string values only, object keys ignored) plus `mcp_servers.*.pass_env`.
/// Invalid YAML returns empty requirements cleanly without panicking or leaking config text.
pub fn discover_config_env_requirements_from_str(yaml: &str) -> DiscoveredEnvRequirements {
    let Ok(root) = serde_yaml_ng::from_str::<Value>(yaml) else {
        return DiscoveredEnvRequirements::default();
    };
    let mut out = DiscoveredEnvRequirements::default();
    collect_from_value(&root, &mut out);
    collect_explicit_env_fields(&root, &mut out);
    out
}

fn collect_from_value(value: &Value, out: &mut DiscoveredEnvRequirements) {
    match value {
        Value::String(s) => scan_substitution_string(s, out),
        Value::Array(items) => {
            for item in items {
                collect_from_value(item, out);
            }
        }
        Value::Object(map) => {
            // Object keys are NOT substituted in Polytoken config.
            for v in map.values() {
                collect_from_value(v, out);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

fn collect_explicit_env_fields(root: &Value, out: &mut DiscoveredEnvRequirements) {
    let Some(servers) = root.get("mcp_servers").and_then(Value::as_object) else {
        return;
    };
    for server in servers.values() {
        let Some(pass_env) = server.get("pass_env").and_then(Value::as_array) else {
            continue;
        };
        for item in pass_env {
            let Some(name) = item.as_str() else {
                continue;
            };
            if is_valid_env_name(name) && !is_blocked_env_name(name) {
                out.explicit_pass_env.insert(name.to_string());
            }
        }
    }
}

/// Left-to-right greedy scanner mirroring `polytoken-config/src/loader/substitute.rs`.
fn scan_substitution_string(input: &str, out: &mut DiscoveredEnvRequirements) {
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'$' {
            i += 1;
            continue;
        }
        match bytes.get(i + 1).copied() {
            None => return,
            Some(b'$') => {
                // Escaped literal `$`.
                i += 2;
            }
            Some(b'(') => {
                // Command substitution `$(...)` — skip with balanced parens.
                let cmd_start = i + 2;
                match scan_command(&input[cmd_start..]) {
                    Some(consumed) => i = cmd_start + consumed,
                    None => return,
                }
            }
            Some(b'{') => {
                match scan_braced(input, i, out) {
                    Some(next_i) => i = next_i,
                    None => return,
                }
            }
            Some(c) if is_ident_start(c) => {
                let start = i + 1;
                let mut end = start + 1;
                while end < bytes.len() && is_ident_continue(bytes[end]) {
                    end += 1;
                }
                let name = &input[start..end];
                if is_valid_env_name(name) && !is_blocked_env_name(name) {
                    out.required.insert(name.to_string());
                }
                i = end;
            }
            Some(_) => {
                // Malformed `$<other>` — stop scanning this string safely.
                return;
            }
        }
    }
}

fn scan_braced(input: &str, dollar_pos: usize, out: &mut DiscoveredEnvRequirements) -> Option<usize> {
    let bytes = input.as_bytes();
    let content_start = dollar_pos + 2;
    if content_start >= bytes.len() || !is_ident_start(bytes[content_start]) {
        return None;
    }
    let mut name_end = content_start + 1;
    while name_end < bytes.len() && is_ident_continue(bytes[name_end]) {
        name_end += 1;
    }
    if name_end >= bytes.len() {
        return None;
    }
    let name = &input[content_start..name_end];
    if bytes[name_end] == b'}' {
        if is_valid_env_name(name) && !is_blocked_env_name(name) {
            out.required.insert(name.to_string());
        }
        return Some(name_end + 1);
    }
    // `${VAR:-default}` is the only default form supported by Polytoken.
    if bytes[name_end] == b':' && bytes.get(name_end + 1) == Some(&b'-') {
        let body_start = name_end + 2;
        let consumed = scan_default_body(&input[body_start..])?;
        if is_valid_env_name(name) && !is_blocked_env_name(name) {
            out.optional_with_default.insert(name.to_string());
        }
        return Some(body_start + consumed);
    }
    // Unsupported forms like `${VAR-default}` or `${VAR:+alt}` are malformed in Polytoken.
    None
}

fn scan_default_body(input: &str) -> Option<usize> {
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'}' => return Some(i + 1),
            b'$' => match bytes.get(i + 1).copied() {
                Some(b'$') => i += 2,
                Some(b'(') => {
                    let cmd_start = i + 2;
                    let consumed = scan_command(&input[cmd_start..])?;
                    i = cmd_start + consumed;
                }
                _ => return None,
            },
            _ => i += 1,
        }
    }
    None
}

fn scan_command(input: &str) -> Option<usize> {
    let bytes = input.as_bytes();
    let mut depth = 1u32;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i + 1);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// Open `path` once and verify on the open file descriptor that it is a trusted local user
/// config file (regular file, bounded size, non-world-writable parent and file, owned by current
/// user or user-owned symlink to a read-only root-owned file).
///
/// Returns `Ok(None)` when `path` does not exist, `Ok(Some(file))` when trusted, or `Err`
/// when untrusted or unreadable.
fn open_and_verify_trusted_user_config_file(
    path: &Path,
) -> Result<Option<std::fs::File>, FleetError> {
    let file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(FleetError::ShellEnv(
                "Unable to open local Polytoken config file.".to_string(),
            ));
        }
    };
    let meta = file.metadata().map_err(|_| {
        FleetError::ShellEnv("Unable to inspect local Polytoken config file metadata.".to_string())
    })?;
    if !meta.is_file() {
        return Err(FleetError::ShellEnv(
            "Local Polytoken config path is not a regular file.".to_string(),
        ));
    }
    if meta.len() > MAX_CONFIG_FILE_BYTES {
        return Err(FleetError::ShellEnv(
            "Local Polytoken config file exceeds the maximum supported size.".to_string(),
        ));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let euid = unsafe { libc::geteuid() };
        let parent = path.parent().ok_or_else(|| {
            FleetError::ShellEnv("Local Polytoken config path has no parent directory.".to_string())
        })?;
        let parent_meta = std::fs::metadata(parent).map_err(|_| {
            FleetError::ShellEnv(
                "Unable to inspect local Polytoken config parent directory metadata.".to_string(),
            )
        })?;
        if (parent_meta.mode() & 0o002) != 0 {
            return Err(FleetError::ShellEnv(
                "Refusing to read Polytoken config from a world-writable directory.".to_string(),
            ));
        }
        if parent_meta.uid() != euid && parent_meta.uid() != 0 {
            return Err(FleetError::ShellEnv(
                "Refusing to read Polytoken config from a directory owned by another user."
                    .to_string(),
            ));
        }
        if (meta.mode() & 0o002) != 0 {
            return Err(FleetError::ShellEnv(
                "Refusing to read world-writable Polytoken config file.".to_string(),
            ));
        }
        let owner_ok = if meta.uid() == euid {
            true
        } else {
            // Allow user-owned symlinks pointing to read-only root-owned files (e.g. Nix store).
            std::fs::symlink_metadata(path)
                .map(|link_meta| {
                    link_meta.uid() == euid && meta.uid() == 0 && (meta.mode() & 0o022) == 0
                })
                .unwrap_or(false)
        };
        if !owner_ok {
            return Err(FleetError::ShellEnv(
                "Refusing to read Polytoken config file owned by another user.".to_string(),
            ));
        }
    }

    Ok(Some(file))
}

/// Verify that `path` is a trusted local user config file and return `Ok(true)` if readable,
/// `Ok(false)` if missing, or `Err` if untrusted (e.g. world-writable or owned by another user).
pub fn verify_trusted_user_config_file(path: &Path) -> Result<bool, FleetError> {
    Ok(open_and_verify_trusted_user_config_file(path)?.is_some())
}

/// Read and parse a trusted user `config.yaml` file from a single validated descriptor with a
/// bounded read cap.
pub fn discover_config_env_requirements_from_file(
    path: &Path,
) -> Result<DiscoveredEnvRequirements, FleetError> {
    let Some(file) = open_and_verify_trusted_user_config_file(path)? else {
        return Ok(DiscoveredEnvRequirements::default());
    };
    let mut bytes = Vec::new();
    file.take(MAX_CONFIG_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| {
            FleetError::ShellEnv("Unable to read local Polytoken config file.".to_string())
        })?;
    if (bytes.len() as u64) > MAX_CONFIG_FILE_BYTES {
        return Err(FleetError::ShellEnv(
            "Local Polytoken config file exceeds the maximum supported size.".to_string(),
        ));
    }
    let Ok(raw) = String::from_utf8(bytes) else {
        return Ok(DiscoveredEnvRequirements::default());
    };
    Ok(discover_config_env_requirements_from_str(&raw))
}

/// Supported interactive login shell families.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellKind {
    Zsh,
    Fish,
    Posix,
}

/// Classify a shell executable path into a supported [`ShellKind`].
pub fn classify_shell(shell_path: &Path) -> Result<ShellKind, String> {
    let name = shell_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match name.as_str() {
        "zsh" => Ok(ShellKind::Zsh),
        "fish" => Ok(ShellKind::Fish),
        "bash" | "sh" | "dash" | "ksh" => Ok(ShellKind::Posix),
        other => Err(if other.is_empty() {
            "unknown".to_string()
        } else {
            other.to_string()
        }),
    }
}

/// Build the fixed argv for invoking `kind` as an interactive login shell running `helper_bin`.
pub fn build_shell_probe_args(
    kind: ShellKind,
    helper_bin: &Path,
    nonce: &str,
    names: &[String],
) -> Vec<OsString> {
    let cmd = match kind {
        ShellKind::Zsh | ShellKind::Posix => POSIX_PROBE_CMD,
        ShellKind::Fish => FISH_PROBE_CMD,
    };
    let mut args = Vec::with_capacity(6 + names.len());
    args.push(OsString::from("-l"));
    args.push(OsString::from("-i"));
    args.push(OsString::from("-c"));
    args.push(OsString::from(cmd));
    args.push(helper_bin.as_os_str().to_os_string());
    args.push(OsString::from(nonce));
    for name in names {
        args.push(OsString::from(name));
    }
    args
}

fn begin_marker(nonce: &str) -> String {
    format!("__PT_ENV_BEGIN_{nonce}__\n")
}

fn end_marker(nonce: &str) -> String {
    format!("\n__PT_ENV_END_{nonce}__")
}

fn is_valid_nonce(nonce: &str) -> bool {
    (16..=64).contains(&nonce.len()) && nonce.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Entrypoint for binaries (`pt-tauri`, `pt-headless-host`) to handle `__pt-env-probe`
/// immediately at startup before initializing GUI/runtime subsystems.
pub fn maybe_run_env_probe_cli() -> Option<i32> {
    let args: Vec<OsString> = std::env::args_os().collect();
    if args.get(1).and_then(|s| s.to_str()) != Some(ENV_PROBE_ARG) {
        return None;
    }
    let mut stdout = std::io::stdout().lock();
    Some(run_env_probe_cli_with_lookup(
        &args,
        |name| std::env::var(name).ok(),
        &mut stdout,
    ))
}

/// Entrypoint for the dedicated `pt-env-probe` helper binary.
pub fn run_env_probe_cli() -> i32 {
    let args: Vec<OsString> = std::env::args_os().collect();
    let mut stdout = std::io::stdout().lock();
    run_env_probe_cli_with_lookup(&args, |name| std::env::var(name).ok(), &mut stdout)
}

/// Pure testable implementation of the narrow environment probe CLI.
///
/// Looks up ONLY the explicitly requested, valid, non-blocked variable names and writes
/// a nonce-framed JSON object to `out`. Never enumerates `std::env::vars()`.
pub fn run_env_probe_cli_with_lookup<F>(
    args: &[OsString],
    env_lookup: F,
    out: &mut dyn Write,
) -> i32
where
    F: Fn(&str) -> Option<String>,
{
    if args.get(1).and_then(|s| s.to_str()) != Some(ENV_PROBE_ARG) {
        return 2;
    }
    let Some(nonce) = args.get(2).and_then(|s| s.to_str()) else {
        return 2;
    };
    if !is_valid_nonce(nonce) {
        return 2;
    }
    let mut found: BTreeMap<String, String> = BTreeMap::new();
    for raw_name in args.iter().skip(3) {
        let Some(name) = raw_name.to_str() else {
            continue;
        };
        if !is_valid_env_name(name) || is_blocked_env_name(name) {
            continue;
        }
        if let Some(value) = env_lookup(name) {
            if !value.is_empty() {
                found.insert(name.to_string(), value);
            }
        }
    }
    let Ok(payload) = serde_json::to_string(&found) else {
        return 1;
    };
    let framed = format!("\n{}{}{}\n", begin_marker(nonce), payload, end_marker(nonce));
    if out.write_all(framed.as_bytes()).is_err() || out.flush().is_err() {
        return 1;
    }
    0
}

/// Extract the nonce-framed JSON payload from raw probe stdout, discarding startup noise
/// (including any non-UTF-8 bytes outside the framed region).
pub fn parse_framed_probe_output(
    raw: &[u8],
    nonce: &str,
    requested: &BTreeSet<String>,
) -> Result<BTreeMap<String, String>, &'static str> {
    let begin = begin_marker(nonce);
    let end = end_marker(nonce);
    let begin_bytes = begin.as_bytes();
    let end_bytes = end.as_bytes();
    let start_pos = raw
        .windows(begin_bytes.len())
        .rposition(|window| window == begin_bytes)
        .ok_or("missing_begin_marker")?;
    let rest = &raw[start_pos + begin_bytes.len()..];
    let end_pos = rest
        .windows(end_bytes.len())
        .position(|window| window == end_bytes)
        .ok_or("missing_end_marker")?;
    let json_slice = std::str::from_utf8(&rest[..end_pos]).map_err(|_| "invalid_utf8")?;
    let parsed: BTreeMap<String, String> =
        serde_json::from_str(json_slice).map_err(|_| "invalid_json")?;
    let mut validated = BTreeMap::new();
    for (k, v) in parsed {
        if requested.contains(&k)
            && is_valid_env_name(&k)
            && !is_blocked_env_name(&k)
            && !v.is_empty()
        {
            validated.insert(k, v);
        }
    }
    Ok(validated)
}

/// Options controlling shell-based environment resolution (defaulting to production settings,
/// with overrides for deterministic isolated testing).
#[derive(Debug, Clone)]
pub struct ShellEnvOptions {
    /// Override the login shell executable path (used in tests with fake shells).
    pub shell_override: Option<PathBuf>,
    /// Override the probe helper executable path (defaults to `std::env::current_exe()`).
    pub helper_bin_override: Option<PathBuf>,
    /// Maximum runtime for the interactive login shell invocation.
    pub timeout: Duration,
    /// Maximum bytes read from the shell's stdout.
    pub max_output_bytes: usize,
    /// Optional explicit ambient env snapshot for config-root resolution (tests).
    pub ambient_env_override: Option<AmbientConfigEnv>,
    /// Optional explicit inherited env snapshot (tests; avoids mutating process-global env).
    pub inherited_env_override: Option<BTreeMap<String, String>>,
    /// Extra environment variables passed ONLY to the spawned shell probe process (tests).
    pub shell_extra_env: BTreeMap<String, String>,
}

impl Default for ShellEnvOptions {
    fn default() -> Self {
        Self {
            shell_override: None,
            helper_bin_override: None,
            timeout: DEFAULT_SHELL_PROBE_TIMEOUT,
            max_output_bytes: DEFAULT_MAX_SHELL_PROBE_OUTPUT_BYTES,
            ambient_env_override: None,
            inherited_env_override: None,
            shell_extra_env: BTreeMap::new(),
        }
    }
}

fn inherited_var_non_empty(name: &str, options: &ShellEnvOptions) -> bool {
    if let Some(map) = &options.inherited_env_override {
        return map.get(name).is_some_and(|v| !v.is_empty());
    }
    std::env::var_os(name).is_some_and(|v| !v.is_empty())
}

fn resolve_user_shell(options: &ShellEnvOptions) -> Option<PathBuf> {
    if let Some(override_shell) = &options.shell_override {
        return Some(override_shell.clone());
    }
    if let Some(env_map) = &options.inherited_env_override {
        if let Some(shell) = env_map
            .get("SHELL")
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(PathBuf::from(shell));
        }
    } else if let Ok(shell) = std::env::var("SHELL") {
        let trimmed = shell.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }

    #[cfg(unix)]
    {
        if let Some(pw_shell) = lookup_passwd_shell() {
            return Some(pw_shell);
        }
    }

    let zsh = PathBuf::from("/bin/zsh");
    if zsh.is_file() {
        return Some(zsh);
    }
    let sh = PathBuf::from("/bin/sh");
    if sh.is_file() {
        return Some(sh);
    }
    None
}

#[cfg(unix)]
fn lookup_passwd_shell() -> Option<PathBuf> {
    unsafe {
        let uid = libc::geteuid();
        let mut pwd: libc::passwd = std::mem::zeroed();
        let mut result: *mut libc::passwd = std::ptr::null_mut();
        let initial = match libc::sysconf(libc::_SC_GETPW_R_SIZE_MAX) {
            n if n > 0 => usize::try_from(n).unwrap_or(16_384).clamp(1024, 65_536),
            _ => 16_384,
        };
        let mut buf_len = initial;
        loop {
            let mut buf = vec![0u8; buf_len];
            let rc = libc::getpwuid_r(
                uid,
                &mut pwd,
                buf.as_mut_ptr().cast::<libc::c_char>(),
                buf.len(),
                &mut result,
            );
            if rc == libc::ERANGE && buf_len < 1024 * 1024 {
                buf_len *= 2;
                continue;
            }
            if rc != 0 || result.is_null() || pwd.pw_shell.is_null() {
                return None;
            }
            let cstr = std::ffi::CStr::from_ptr(pwd.pw_shell);
            let text = cstr.to_str().ok()?.trim();
            return if text.is_empty() {
                None
            } else {
                Some(PathBuf::from(text))
            };
        }
    }
}

fn resolve_helper_bin(options: &ShellEnvOptions) -> Result<PathBuf, FleetError> {
    if let Some(bin) = &options.helper_bin_override {
        if bin.is_absolute() && bin.is_file() {
            return Ok(bin.clone());
        }
        return Err(FleetError::ShellEnv(
            "Configured environment probe helper binary is missing or not an absolute path."
                .to_string(),
        ));
    }
    let exe = std::env::current_exe().map_err(|_| {
        FleetError::ShellEnv("Unable to determine current executable path for env probe.".to_string())
    })?;
    if !exe.is_absolute() || !exe.is_file() {
        return Err(FleetError::ShellEnv(
            "Current executable path is unavailable for env probe.".to_string(),
        ));
    }
    Ok(exe)
}

fn missing_env_remediation(shell_hint: Option<&str>) -> String {
    match shell_hint {
        Some("fish") => "Export them in your fish login configuration (for example ~/.config/fish/config.fish) or launch environment and try again.".to_string(),
        _ => "Export them in your interactive login shell profile (for example ~/.zshrc, ~/.zprofile, or ~/.config/fish/config.fish) and try again.".to_string(),
    }
}

fn format_missing_names_suffix(missing_required: &[String]) -> String {
    if missing_required.is_empty() {
        String::new()
    } else {
        format!(
            " Missing required variable(s): {}.",
            missing_required.join(", ")
        )
    }
}

struct ShellProcessGroupGuard {
    #[cfg(unix)]
    pgid: Option<i32>,
}

impl ShellProcessGroupGuard {
    fn new(child: &tokio::process::Child) -> Self {
        #[cfg(unix)]
        {
            let pgid = child.id().and_then(|pid| i32::try_from(pid).ok());
            Self { pgid }
        }
        #[cfg(not(unix))]
        {
            let _ = child;
            Self {}
        }
    }

    fn disarm(&mut self) {
        #[cfg(unix)]
        {
            self.pgid = None;
        }
    }
}

impl Drop for ShellProcessGroupGuard {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(pgid) = self.pgid.take() {
            unsafe {
                let _ = libc::killpg(pgid, libc::SIGKILL);
            }
        }
    }
}

#[cfg(unix)]
async fn terminate_shell_process(child: &mut tokio::process::Child) {
    if let Some(pid) = child.id() {
        if let Ok(pgid) = i32::try_from(pid) {
            unsafe {
                // Kill the entire process group created by `.process_group(0)`.
                let _ = libc::killpg(pgid, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
}

#[cfg(not(unix))]
async fn terminate_shell_process(child: &mut tokio::process::Child) {
    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
}

/// Resolve missing local Polytoken config environment variables asynchronously before spawning
/// a local Polytoken child (`new`, `continue`, or `export-session`).
///
/// Returns ONLY the missing, validated, non-blocked variables that should be added to the child
/// process via `Command::env`. Never caches results persistently and never leaks secret values,
/// config fragments, or shell output in errors.
pub async fn resolve_missing_polytoken_child_env(
    explicit_config_dir: Option<&Path>,
    data_dir_override: Option<&Path>,
    options: &ShellEnvOptions,
) -> Result<BTreeMap<String, String>, FleetError> {
    let ambient = options
        .ambient_env_override
        .clone()
        .unwrap_or_else(AmbientConfigEnv::from_process);
    let Some(ResolvedPolytokenConfig { config_file, .. }) =
        resolve_polytoken_config_root_with_env(explicit_config_dir, data_dir_override, &ambient)
    else {
        return Ok(BTreeMap::new());
    };

    let requirements = discover_config_env_requirements_from_file(&config_file)?;
    let missing_required: Vec<String> = requirements
        .required
        .iter()
        .filter(|name| !inherited_var_non_empty(name, options))
        .cloned()
        .collect();
    let missing_pass_env: Vec<String> = requirements
        .explicit_pass_env
        .iter()
        .filter(|name| !inherited_var_non_empty(name, options))
        .cloned()
        .collect();

    let mut to_query_set: BTreeSet<String> = BTreeSet::new();
    for name in &missing_required {
        to_query_set.insert(name.clone());
    }
    for name in &missing_pass_env {
        to_query_set.insert(name.clone());
    }

    // Skip running the shell completely when nothing is missing.
    if to_query_set.is_empty() {
        return Ok(BTreeMap::new());
    }

    let to_query: Vec<String> = to_query_set.iter().cloned().collect();
    let shell_path = resolve_user_shell(options).ok_or_else(|| {
        FleetError::ShellEnv(format!(
            "Unable to locate a login shell to resolve missing Polytoken config environment variables.{} {}",
            format_missing_names_suffix(&missing_required),
            missing_env_remediation(None)
        ))
    })?;

    if !shell_path.is_file() {
        return Err(FleetError::ShellEnv(format!(
            "Configured login shell '{}' does not exist.{} {}",
            shell_path.display(),
            format_missing_names_suffix(&missing_required),
            missing_env_remediation(None)
        )));
    }

    let shell_kind = classify_shell(&shell_path).map_err(|unsupported| {
        FleetError::ShellEnv(format!(
            "Login shell '{unsupported}' is not supported for environment resolution (supported: zsh, fish, bash, sh).{} {}",
            format_missing_names_suffix(&missing_required),
            missing_env_remediation(None)
        ))
    })?;

    let shell_hint = match shell_kind {
        ShellKind::Fish => Some("fish"),
        ShellKind::Zsh => Some("zsh"),
        ShellKind::Posix => Some("posix"),
    };

    let helper_bin = resolve_helper_bin(options)?;
    let nonce = Uuid::new_v4().simple().to_string();
    let args = build_shell_probe_args(shell_kind, &helper_bin, &nonce, &to_query);

    let mut cmd = tokio::process::Command::new(&shell_path);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    for (k, v) in &options.shell_extra_env {
        cmd.env(k, v);
    }
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }

    let mut child = cmd.spawn().map_err(|_| {
        FleetError::ShellEnv(format!(
            "Failed to start login shell '{}' to resolve Polytoken config environment variables.{} {}",
            shell_path.display(),
            format_missing_names_suffix(&missing_required),
            missing_env_remediation(shell_hint)
        ))
    })?;
    let mut pgid_guard = ShellProcessGroupGuard::new(&child);

    let mut stdout = child.stdout.take().ok_or_else(|| {
        FleetError::ShellEnv(
            "Failed to capture probe output from login shell.".to_string(),
        )
    })?;

    let max_bytes = options.max_output_bytes;
    let read_fut = async {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = stdout.read(&mut chunk).await.map_err(|_| "io_error")?;
            if n == 0 {
                break;
            }
            if buf.len().saturating_add(n) > max_bytes {
                return Err("oversized");
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        let status = child.wait().await.map_err(|_| "wait_error")?;
        Ok((buf, status))
    };

    let (raw_stdout, status) = match tokio::time::timeout(options.timeout, read_fut).await {
        Ok(Ok(pair)) => {
            pgid_guard.disarm();
            pair
        }
        Ok(Err("oversized")) => {
            terminate_shell_process(&mut child).await;
            pgid_guard.disarm();
            return Err(FleetError::ShellEnv(format!(
                "Login shell output exceeded the {} KiB limit while resolving Polytoken config environment variables.{} Reduce startup output or export variables in your launch environment.",
                max_bytes / 1024,
                format_missing_names_suffix(&missing_required)
            )));
        }
        Ok(Err(_)) => {
            terminate_shell_process(&mut child).await;
            pgid_guard.disarm();
            return Err(FleetError::ShellEnv(format!(
                "Failed while reading environment probe response from login shell.{} {}",
                format_missing_names_suffix(&missing_required),
                missing_env_remediation(shell_hint)
            )));
        }
        Err(_) => {
            terminate_shell_process(&mut child).await;
            pgid_guard.disarm();
            return Err(FleetError::ShellEnv(format!(
                "Login shell timed out after {} ms while resolving Polytoken config environment variables.{} Check shell startup files for interactive prompts or slow commands.",
                options.timeout.as_millis(),
                format_missing_names_suffix(&missing_required)
            )));
        }
    };

    if !status.success() {
        return Err(FleetError::ShellEnv(format!(
            "Login shell exited unsuccessfully while resolving Polytoken config environment variables.{} {}",
            format_missing_names_suffix(&missing_required),
            missing_env_remediation(shell_hint)
        )));
    }

    let probed = parse_framed_probe_output(&raw_stdout, &nonce, &to_query_set).map_err(|_| {
        FleetError::ShellEnv(format!(
            "Login shell did not return a valid environment probe frame.{} {}",
            format_missing_names_suffix(&missing_required),
            missing_env_remediation(shell_hint)
        ))
    })?;

    // Preserve inherited non-empty values even if the probe returned them.
    let mut resolved = BTreeMap::new();
    for (k, v) in probed {
        if !inherited_var_non_empty(&k, options) && !v.is_empty() {
            resolved.insert(k, v);
        }
    }

    let still_missing: Vec<String> = missing_required
        .into_iter()
        .filter(|name| !resolved.contains_key(name))
        .collect();
    if !still_missing.is_empty() {
        return Err(FleetError::MissingConfigEnv {
            missing: still_missing,
            remediation: missing_env_remediation(shell_hint),
        });
    }

    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_env_names_and_blocks_sensitive_vars() {
        assert!(is_valid_env_name("ANTHROPIC_API_KEY"));
        assert!(is_valid_env_name("_PRIVATE_1"));
        assert!(!is_valid_env_name(""));
        assert!(!is_valid_env_name("123_BAD"));
        assert!(!is_valid_env_name("BAD-NAME"));
        assert!(!is_valid_env_name("BAD.NAME"));
        assert!(!is_valid_env_name("BAD NAME"));

        assert!(!is_blocked_env_name("ANTHROPIC_API_KEY"));
        assert!(!is_blocked_env_name("OPENAI_API_KEY"));
        assert!(!is_blocked_env_name("GITHUB_TOKEN"));

        for blocked in [
            "PATH",
            "path",
            "PATHEXT",
            "DYLD_INSERT_LIBRARIES",
            "DYLD_LIBRARY_PATH",
            "LD_PRELOAD",
            "LD_LIBRARY_PATH",
            "HOME",
            "XDG_CONFIG_HOME",
            "XDG_DATA_HOME",
            "POLYTOKEN_DATA_PATH",
            "POLYTOKEN_DATA_DIR",
            "POLYTOKEN_CONFIG_PATH",
            "PT_GUI_FEEDBACK",
            "TMPDIR",
            "SHELL",
            "ZDOTDIR",
            "BASH_ENV",
        ] {
            assert!(is_blocked_env_name(blocked), "{blocked} must be blocked");
        }
    }

    #[test]
    fn discovers_requirements_mirroring_polytoken_syntax_comments_defaults_and_pass_env() {
        let yaml = r#"
# Commented-out secret should never be discovered:
# providers:
#   ghost:
#     auth:
#       key: ${COMMENTED_OUT_KEY}
version: 4
providers:
  anthropic:
    auth:
      type: static_key
      key: ${ANTHROPIC_API_KEY}
  openai:
    auth:
      type: static_key
      key: $OPENAI_API_KEY
  fallback_provider:
    url: "${CUSTOM_BASE_URL:-https://api.example.com}"
    token: "${FALLBACK_WITH_CMD:-$(echo default)}"
  escaped_and_cmd:
    literal_dollar: "$$NOT_A_VAR and $${ALSO_NOT_A_VAR}"
    cmd_only: "$(echo $INSIDE_CMD_NOT_CONFIG)"
    malformed_no_colon: "${NO_COLON-default}"
    blocked_vars: "${PATH}:${DYLD_INSERT_LIBRARIES}:${HOME}:${POLYTOKEN_DATA_PATH}:${XDG_CONFIG_HOME}"
  $KEY_IS_NOT_SUBSTITUTED:
    auth:
      key: "plain"
mcp_servers:
  github:
    transport: stdio
    command: npx
    pass_env:
      - GITHUB_TOKEN
      - PATH
      - DYLD_LIBRARY_PATH
      - BAD-NAME
    env:
      EXTRA_SECRET: "${MCP_EXTRA_SECRET}"
"#;
        let reqs = discover_config_env_requirements_from_str(yaml);
        assert_eq!(
            reqs.required,
            BTreeSet::from([
                "ANTHROPIC_API_KEY".to_string(),
                "MCP_EXTRA_SECRET".to_string(),
                "OPENAI_API_KEY".to_string(),
            ])
        );
        assert_eq!(
            reqs.explicit_pass_env,
            BTreeSet::from(["GITHUB_TOKEN".to_string()])
        );
        assert_eq!(
            reqs.optional_with_default,
            BTreeSet::from([
                "CUSTOM_BASE_URL".to_string(),
                "FALLBACK_WITH_CMD".to_string(),
            ])
        );
    }

    #[test]
    fn invalid_yaml_is_handled_cleanly_without_crashing() {
        let broken = "providers: [this is { broken: ${SECRET_KEY}\n";
        let reqs = discover_config_env_requirements_from_str(broken);
        assert!(reqs.required.is_empty());
        assert!(reqs.explicit_pass_env.is_empty());
        assert!(reqs.optional_with_default.is_empty());
    }

    #[test]
    fn probe_cli_returns_only_requested_valid_non_blocked_vars_including_multiline() {
        let nonce = "0123456789abcdef0123456789abcdef";
        let args: Vec<OsString> = vec![
            "pt-env-probe".into(),
            ENV_PROBE_ARG.into(),
            nonce.into(),
            "ANTHROPIC_API_KEY".into(),
            "MULTILINE_CERT".into(),
            "PATH".into(),
            "DYLD_INSERT_LIBRARIES".into(),
            "INVALID-NAME".into(),
        ];
        let mut out = Vec::new();
        let code = run_env_probe_cli_with_lookup(
            &args,
            |k| match k {
                "ANTHROPIC_API_KEY" => Some("sk-ant-test".to_string()),
                "MULTILINE_CERT" => Some("line1\nline2\nline3".to_string()),
                "UNREQUESTED_SECRET" => Some("should-never-appear".to_string()),
                "PATH" => Some("/evil/bin".to_string()),
                "DYLD_INSERT_LIBRARIES" => Some("/evil.dylib".to_string()),
                _ => None,
            },
            &mut out,
        );
        assert_eq!(code, 0);
        let text = String::from_utf8(out.clone()).expect("utf8");
        assert!(!text.contains("UNREQUESTED_SECRET"));
        assert!(!text.contains("should-never-appear"));
        assert!(!text.contains("/evil/bin"));
        assert!(!text.contains("/evil.dylib"));

        let mut noisy = b"oh-my-zsh startup banner\nmore noise\n".to_vec();
        noisy.extend_from_slice(&out);
        noisy.extend_from_slice(b"trailing noise\n");

        let requested = BTreeSet::from([
            "ANTHROPIC_API_KEY".to_string(),
            "MULTILINE_CERT".to_string(),
        ]);
        let parsed = parse_framed_probe_output(&noisy, nonce, &requested).expect("parse framed");
        assert_eq!(parsed.get("ANTHROPIC_API_KEY").map(String::as_str), Some("sk-ant-test"));
        assert_eq!(
            parsed.get("MULTILINE_CERT").map(String::as_str),
            Some("line1\nline2\nline3")
        );
        assert_eq!(parsed.len(), 2);
    }

    #[test]
    fn classifies_zsh_fish_posix_and_rejects_unsupported_shells() {
        assert_eq!(classify_shell(Path::new("/bin/zsh")), Ok(ShellKind::Zsh));
        assert_eq!(
            classify_shell(Path::new("/opt/homebrew/bin/fish")),
            Ok(ShellKind::Fish)
        );
        assert_eq!(classify_shell(Path::new("/bin/bash")), Ok(ShellKind::Posix));
        assert_eq!(classify_shell(Path::new("/bin/sh")), Ok(ShellKind::Posix));
        assert_eq!(
            classify_shell(Path::new("/bin/csh")),
            Err("csh".to_string())
        );
        assert_eq!(
            classify_shell(Path::new("/usr/bin/nologin")),
            Err("nologin".to_string())
        );
    }

    #[test]
    fn builds_fixed_shell_commands_for_zsh_and_fish_without_interpolating_names() {
        let helper = Path::new("/abs/pt-env-probe");
        let nonce = "0123456789abcdef0123456789abcdef";
        let names = vec!["ANTHROPIC_API_KEY".to_string(), "OPENAI_API_KEY".to_string()];

        let zsh_args = build_shell_probe_args(ShellKind::Zsh, helper, nonce, &names);
        assert_eq!(zsh_args[0], "-l");
        assert_eq!(zsh_args[1], "-i");
        assert_eq!(zsh_args[2], "-c");
        assert_eq!(zsh_args[3], POSIX_PROBE_CMD);
        assert_eq!(zsh_args[4], "/abs/pt-env-probe");
        assert_eq!(zsh_args[5], nonce);
        assert_eq!(zsh_args[6], "ANTHROPIC_API_KEY");
        assert_eq!(zsh_args[7], "OPENAI_API_KEY");

        let fish_args = build_shell_probe_args(ShellKind::Fish, helper, nonce, &names);
        assert_eq!(fish_args[0], "-l");
        assert_eq!(fish_args[1], "-i");
        assert_eq!(fish_args[2], "-c");
        assert_eq!(fish_args[3], FISH_PROBE_CMD);
        assert_eq!(fish_args[4], "/abs/pt-env-probe");
        assert_eq!(fish_args[5], nonce);
        assert_eq!(fish_args[6], "ANTHROPIC_API_KEY");
        assert_eq!(fish_args[7], "OPENAI_API_KEY");
    }

    #[cfg(unix)]
    #[test]
    fn rejects_world_writable_config_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!(
            "pt-fleet-untrusted-cfg-{}",
            Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let cfg = dir.join("config.yaml");
        std::fs::write(&cfg, "providers:\n  p:\n    auth:\n      key: ${SECRET_KEY}\n")
            .expect("write");
        std::fs::set_permissions(&cfg, std::fs::Permissions::from_mode(0o666)).expect("chmod");
        let err = verify_trusted_user_config_file(&cfg).expect_err("world-writable must fail");
        let msg = err.to_string();
        assert!(msg.contains("world-writable"), "unexpected err: {msg}");
        assert!(!msg.contains("SECRET_KEY"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_framed_probe_output_ignores_non_utf8_startup_and_trailing_noise() {
        let nonce = "fedcba9876543210fedcba9876543210";
        let mut raw = vec![0xff, 0xfe, 0x00, 0x80, b'\n'];
        raw.extend_from_slice(begin_marker(nonce).as_bytes());
        raw.extend_from_slice(br#"{"API_KEY":"ok-value"}"#);
        raw.extend_from_slice(end_marker(nonce).as_bytes());
        raw.extend_from_slice(&[b'\n', 0xc3, 0x28, 0xff]);

        let requested = BTreeSet::from(["API_KEY".to_string()]);
        let parsed = parse_framed_probe_output(&raw, nonce, &requested)
            .expect("non-UTF-8 noise outside markers must be ignored");
        assert_eq!(parsed.get("API_KEY").map(String::as_str), Some("ok-value"));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_oversized_config_file_without_reading_unbounded_bytes() {
        let dir = std::env::temp_dir().join(format!(
            "pt-fleet-oversized-cfg-{}",
            Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let cfg = dir.join("config.yaml");
        let oversized = vec![b'a'; (MAX_CONFIG_FILE_BYTES as usize) + 64];
        std::fs::write(&cfg, &oversized).expect("write oversized");
        let err = discover_config_env_requirements_from_file(&cfg)
            .expect_err("oversized config must fail");
        assert!(err.to_string().contains("exceeds the maximum supported size"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn lookup_passwd_shell_via_getpwuid_r_is_safe_and_non_empty() {
        let shell = lookup_passwd_shell();
        if let Some(path) = shell {
            assert!(!path.as_os_str().is_empty());
        }
    }
}

//! Local Polytoken session discovery and lifecycle management.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use pt_bridge::{
    ArchiveRiskSummary, ArtifactEntry, HistoricalSessionEntry, SessionActivitySummary,
    SessionLifecycleState, SessionSummary, WarmCacheStatus,
};
use pt_client::{scan_scratch_artifacts, DaemonClient, ZeroizingToken};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::archive::{inspect_local_daemon_presence, process_alive, HostDaemonPresence};
use crate::env::{apply_augmented_path, resolve_executable};
use crate::error::FleetError;
use crate::shell_env::{
    is_blocked_env_name, is_valid_env_name, resolve_missing_polytoken_child_env, ShellEnvOptions,
};

pub const DEFAULT_POLYTOKEN_BIN: &str = "polytoken";

/// Parsed `record.json` written by a local daemon session.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SessionRecord {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub process_start_token: Option<u64>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub project_path: Option<String>,
    #[serde(default)]
    pub session_title: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub last_heartbeat_at: Option<String>,
    #[serde(default)]
    pub credential_file_path: Option<String>,
}

/// Parsed `session.json` metadata (subset used by the fleet).
#[derive(Debug, Clone, Default)]
pub struct ParsedSessionFile {
    pub session_id: Option<String>,
    pub project_path: Option<String>,
    pub title: Option<String>,
    pub starred: bool,
    pub created_at: Option<String>,
    pub last_activity_at: Option<String>,
    pub harness_type: Option<String>,
}

fn value_str(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn value_u64(value: &Value, key: &str) -> Option<u64> {
    value.get(key).and_then(Value::as_u64)
}

pub(crate) fn parse_record_value(value: &Value) -> SessionRecord {
    SessionRecord {
        session_id: value_str(value, "session_id"),
        pid: value_u64(value, "pid").and_then(|pid| u32::try_from(pid).ok()),
        process_start_token: value_u64(value, "process_start_token"),
        port: value_u64(value, "port").and_then(|port| u16::try_from(port).ok()),
        project_path: value_str(value, "project_path"),
        session_title: value_str(value, "session_title"),
        model: value_str(value, "model"),
        started_at: value_str(value, "started_at"),
        last_heartbeat_at: value_str(value, "last_heartbeat_at"),
        credential_file_path: value_str(value, "credential_file_path"),
    }
}

pub(crate) fn parse_session_file(value: &Value) -> ParsedSessionFile {
    let title = value_str(value, "inferred_title")
        .or_else(|| value_str(value, "session_title"))
        .or_else(|| value_str(value, "title"))
        .or_else(|| value_str(value, "last_user_message_preview"));
    let starred = value
        .get("starred")
        .and_then(Value::as_bool)
        .or_else(|| value.get("session_starred").and_then(Value::as_bool))
        .unwrap_or(false);
    ParsedSessionFile {
        session_id: value_str(value, "session_id"),
        project_path: value_str(value, "project_path"),
        title,
        starred,
        created_at: value_str(value, "created_at"),
        last_activity_at: value_str(value, "last_activity_at"),
        harness_type: value_str(value, "harness_type"),
    }
}

/// Validate and parse a Polytoken daemon credential JSON document.
pub fn parse_credential_json(raw: &str, source: &str) -> Result<ZeroizingToken, FleetError> {
    let value: Value = serde_json::from_str(raw).map_err(|_| FleetError::Credential {
        path: source.to_string(),
        reason: "credential file is not valid JSON".to_string(),
    })?;
    let version = value.get("version").and_then(Value::as_u64);
    let kind = value.get("kind").and_then(Value::as_str);
    let token = value.get("token").and_then(Value::as_str);
    if version != Some(1) {
        return Err(FleetError::Credential {
            path: source.to_string(),
            reason: "unsupported credential version".to_string(),
        });
    }
    if kind != Some("polytoken-daemon-credential") {
        return Err(FleetError::Credential {
            path: source.to_string(),
            reason: "unexpected credential kind".to_string(),
        });
    }
    let Some(token) = token.filter(|token| !token.is_empty()) else {
        return Err(FleetError::Credential {
            path: source.to_string(),
            reason: "credential token is missing".to_string(),
        });
    };
    Ok(ZeroizingToken::new(token))
}

pub fn read_credential_token(path: &Path) -> Result<ZeroizingToken, FleetError> {
    let raw = std::fs::read_to_string(path).map_err(|error| FleetError::Credential {
        path: path.to_string_lossy().into_owned(),
        reason: error.kind().to_string(),
    })?;
    parse_credential_json(&raw, &path.to_string_lossy())
}

fn project_name_for(project_path: &str) -> String {
    let trimmed = project_path.trim_end_matches('/');
    trimmed
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty())
        .unwrap_or(trimmed)
        .to_string()
}

pub(crate) fn build_session_summary(
    host_id: &str,
    remote_host_label: Option<&str>,
    session_dir: Option<&Path>,
    session_meta: Option<&ParsedSessionFile>,
    record: Option<&SessionRecord>,
    live: bool,
) -> SessionSummary {
    let dir_session_id = session_dir
        .and_then(|dir| dir.file_name())
        .and_then(|name| name.to_str())
        .map(str::to_string);
    let session_id = record
        .and_then(|record| record.session_id.clone())
        .or_else(|| session_meta.and_then(|meta| meta.session_id.clone()))
        .or(dir_session_id)
        .unwrap_or_default();
    let project_path = record
        .and_then(|record| record.project_path.clone())
        .or_else(|| session_meta.and_then(|meta| meta.project_path.clone()))
        .unwrap_or_default();
    let project_name = project_name_for(&project_path);
    let title = record
        .and_then(|record| record.session_title.clone())
        .filter(|title| !title.is_empty())
        .or_else(|| session_meta.and_then(|meta| meta.title.clone()))
        .unwrap_or_else(|| project_name.clone());
    let starred = session_meta.map(|meta| meta.starred).unwrap_or(false);
    let started_at = session_meta
        .and_then(|meta| meta.created_at.clone())
        .or_else(|| record.and_then(|record| record.started_at.clone()));
    let last_active_at_ms = session_meta
        .and_then(|meta| meta.last_activity_at.as_deref())
        .and_then(pt_client::parse_rfc3339_ms)
        .or_else(|| {
            started_at
                .as_deref()
                .and_then(pt_client::parse_rfc3339_ms)
        })
        .or_else(|| {
            record
                .and_then(|record| record.last_heartbeat_at.as_deref())
                .and_then(pt_client::parse_rfc3339_ms)
        })
        .and_then(|ms| u64::try_from(ms).ok());
    let session_key = format!("{host_id}:{session_id}");
    SessionSummary {
        session_key,
        host_id: host_id.to_string(),
        remote_host_label: remote_host_label.map(str::to_string),
        session_id,
        project_path,
        project_name,
        title,
        starred,
        started_at,
        last_active_at_ms,
        last_user_prompt_at_ms: None,
        latest_fyi: None,
        harness_type: session_meta.and_then(|meta| meta.harness_type.clone()),
        lifecycle: if live {
            SessionLifecycleState::Live
        } else {
            SessionLifecycleState::Stopped
        },
        activity: SessionActivitySummary::default(),
        warm_cache: WarmCacheStatus::UnknownOrCold { pause_reason: None },
        archive_risk: ArchiveRiskSummary {
            requires_double_confirm: false,
            at_risk_items: Vec::new(),
        },
    }
}

/// A discovered session directory with its live metadata/token and scratch artifacts.
#[derive(Debug, Clone)]
pub struct DiscoveredSession {
    pub session_dir: PathBuf,
    pub summary: SessionSummary,
    pub record: Option<SessionRecord>,
    pub token: Option<ZeroizingToken>,
    pub artifacts: Vec<ArtifactEntry>,
}

impl DiscoveredSession {
    pub fn session_id(&self) -> &str {
        &self.summary.session_id
    }

    pub fn session_key(&self) -> &str {
        &self.summary.session_key
    }

    pub fn port(&self) -> Option<u16> {
        self.record.as_ref().and_then(|record| record.port)
    }

    pub fn pid(&self) -> Option<u32> {
        self.record.as_ref().and_then(|record| record.pid)
    }

    pub fn base_url(&self) -> Option<String> {
        self.port().map(|port| format!("http://127.0.0.1:{port}"))
    }

    pub fn daemon_client(&self) -> Result<DaemonClient, FleetError> {
        let port = self.port().ok_or_else(|| {
            FleetError::Spawn(format!(
                "session {} has no daemon port record",
                self.summary.session_id
            ))
        })?;
        let token = self.token.clone().ok_or_else(|| FleetError::Credential {
            path: self.session_dir.to_string_lossy().into_owned(),
            reason: "session credential is unavailable".to_string(),
        })?;
        Ok(DaemonClient::new(format!("http://127.0.0.1:{port}"), token))
    }
}

/// Result of a local session discovery scan, distinguishing complete enumeration
/// from incomplete enumeration or per-session metadata read/parse failures.
#[derive(Debug, Clone, Default)]
pub struct LocalDiscoveryReport {
    pub sessions: Vec<DiscoveredSession>,
    /// True only when `sessions-v1` was enumerated completely without I/O errors
    /// (including when `sessions-v1` does not exist yet).
    pub complete: bool,
    /// Session directory IDs whose metadata (`session.json` / `record.json`) or directory
    /// could not be read/parsed cleanly during this scan. Callers must preserve existing
    /// working-set membership for these IDs instead of treating them as absent.
    pub unreadable_session_ids: std::collections::HashSet<String>,
}

struct SessionDirScan {
    dirs: Vec<PathBuf>,
    complete: bool,
    unreadable_ids: std::collections::HashSet<String>,
}

enum MetadataRead<T> {
    Present(T),
    NotFound,
    Failed,
}

enum InspectOutcome {
    Discovered(Box<DiscoveredSession>),
    Absent,
    Unreadable,
}

fn read_json_metadata<T>(path: &Path, parse: impl FnOnce(&Value) -> T) -> MetadataRead<T> {
    match std::fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(value) => MetadataRead::Present(parse(&value)),
            Err(_) => MetadataRead::Failed,
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => MetadataRead::NotFound,
        Err(_) => MetadataRead::Failed,
    }
}

/// Discovers and drives local Polytoken sessions beneath one data directory.
#[derive(Debug, Clone)]
pub struct LocalHostProvider {
    polytoken_data_dir: PathBuf,
    polytoken_bin: PathBuf,
    polytoken_config_dir_override: Option<PathBuf>,
    has_data_dir_override: bool,
    shell_env_options: ShellEnvOptions,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ExportSessionFormat {
    #[default]
    Html,
    Tar,
}

impl ExportSessionFormat {
    pub fn as_cli_arg(self) -> &'static str {
        match self {
            Self::Html => "html",
            Self::Tar => "tar",
        }
    }

    pub fn file_extension(self) -> &'static str {
        match self {
            Self::Html => "html",
            Self::Tar => "tar.gz",
        }
    }
}

impl LocalHostProvider {
    pub fn new(
        polytoken_data_dir: impl Into<PathBuf>,
        polytoken_bin: impl Into<PathBuf>,
    ) -> Self {
        Self {
            polytoken_data_dir: polytoken_data_dir.into(),
            polytoken_bin: polytoken_bin.into(),
            polytoken_config_dir_override: None,
            has_data_dir_override: false,
            shell_env_options: ShellEnvOptions::default(),
        }
    }

    pub fn with_default_bin(polytoken_data_dir: impl Into<PathBuf>) -> Self {
        Self::new(polytoken_data_dir, PathBuf::from(DEFAULT_POLYTOKEN_BIN))
    }

    /// Mark whether `polytoken_data_dir` came from an explicit isolated data override.
    /// When `true` without a matching config override, ambient config lookup is disabled.
    pub fn with_data_dir_override(mut self, has_override: bool) -> Self {
        self.has_data_dir_override = has_override;
        self
    }

    /// Set an explicit isolated Polytoken config directory override.
    pub fn with_config_dir_override(mut self, config_dir: Option<PathBuf>) -> Self {
        self.polytoken_config_dir_override = config_dir;
        self
    }

    /// Configure shell environment resolution options (used by tests for fake shells / isolation).
    pub fn with_shell_env_options(mut self, options: ShellEnvOptions) -> Self {
        self.shell_env_options = options;
        self
    }

    pub fn polytoken_data_dir(&self) -> &Path {
        &self.polytoken_data_dir
    }

    pub fn polytoken_bin(&self) -> &Path {
        &self.polytoken_bin
    }

    pub fn sessions_v1_dir(&self) -> PathBuf {
        self.polytoken_data_dir.join("sessions-v1")
    }

    fn resolved_polytoken_bin(&self) -> PathBuf {
        resolve_executable(&self.polytoken_bin, "polytoken")
    }

    async fn resolve_missing_child_env(&self) -> Result<BTreeMap<String, String>, FleetError> {
        let data_override = self
            .has_data_dir_override
            .then_some(self.polytoken_data_dir.as_path());
        resolve_missing_polytoken_child_env(
            self.polytoken_config_dir_override.as_deref(),
            data_override,
            &self.shell_env_options,
        )
        .await
    }

    fn apply_env(
        &self,
        command: &mut tokio::process::Command,
        extra_env: &BTreeMap<String, String>,
    ) {
        // Pass ONLY missing validated, non-blocked entries from shell resolution.
        for (key, value) in extra_env {
            if is_valid_env_name(key) && !is_blocked_env_name(key) && !value.is_empty() {
                command.env(key, value);
            }
        }
        // Preserve augmented PATH and explicit Polytoken data/config overrides last so they always win.
        apply_augmented_path(command);
        command.env("POLYTOKEN_DATA_PATH", &self.polytoken_data_dir);
        if let Some(config_dir) = &self.polytoken_config_dir_override {
            command.env("POLYTOKEN_CONFIG_PATH", config_dir);
        } else if self.has_data_dir_override {
            command.env_remove("POLYTOKEN_CONFIG_PATH");
            command.env_remove("POLYTOKEN_CONFIG_DIR");
        }
    }

    async fn inspect_session_dir(&self, session_dir: &Path) -> InspectOutcome {
        let session_json_path = session_dir.join("session.json");
        let record_json_path = session_dir.join("record.json");
        let session_read = read_json_metadata(&session_json_path, parse_session_file);
        let record_read = read_json_metadata(&record_json_path, parse_record_value);
        let (session_meta, record) = match (session_read, record_read) {
            (MetadataRead::NotFound, MetadataRead::NotFound) => return InspectOutcome::Absent,
            (MetadataRead::Failed, _) | (_, MetadataRead::Failed) => {
                return InspectOutcome::Unreadable;
            }
            (MetadataRead::Present(meta), MetadataRead::Present(rec)) => (Some(meta), Some(rec)),
            (MetadataRead::Present(meta), MetadataRead::NotFound) => (Some(meta), None),
            (MetadataRead::NotFound, MetadataRead::Present(rec)) => (None, Some(rec)),
        };
        let token = record
            .as_ref()
            .and_then(|record| record.credential_file_path.as_ref())
            .map(PathBuf::from)
            .or_else(|| {
                let fallback = session_dir.join("credential.json");
                fallback.is_file().then_some(fallback)
            })
            .and_then(|path| read_credential_token(&path).ok());

        let healthy_http = if let (Some(port), Some(token)) = (
            record.as_ref().and_then(|record| record.port),
            token.as_ref(),
        ) {
            let client = DaemonClient::new(format!("http://127.0.0.1:{port}"), token.clone());
            tokio::time::timeout(Duration::from_millis(1500), client.get_health())
                .await
                .map(|result| result.is_ok())
                .unwrap_or(false)
        } else {
            false
        };

        let (live, inaccessible_error) = if healthy_http {
            (true, None)
        } else if record.is_some() {
            match inspect_local_daemon_presence(Some(session_dir), record.as_ref()).await {
                HostDaemonPresence::ConfirmedAbsent => (false, None),
                HostDaemonPresence::Present { detail } | HostDaemonPresence::Unknown { detail } => {
                    let msg = if token.is_none() {
                        format!("session credential unavailable ({detail})")
                    } else {
                        format!("daemon unreachable ({detail})")
                    };
                    (true, Some(msg))
                }
            }
        } else {
            (false, None)
        };

        let mut summary = build_session_summary(
            "local",
            None,
            Some(session_dir),
            session_meta.as_ref(),
            record.as_ref(),
            live,
        );
        if let Some(err) = inaccessible_error {
            summary.activity.discreet_error = Some(err);
            summary.archive_risk = ArchiveRiskSummary {
                requires_double_confirm: true,
                at_risk_items: vec![
                    "inaccessible running daemon (active work unverified)".to_string()
                ],
            };
        }
        let scratch_dir = session_dir.join("scratch");
        let artifacts = scan_scratch_artifacts(&scratch_dir);
        InspectOutcome::Discovered(Box::new(DiscoveredSession {
            session_dir: session_dir.to_path_buf(),
            summary,
            record,
            token,
            artifacts,
        }))
    }

    async fn session_dirs(&self) -> Result<SessionDirScan, FleetError> {
        let entries = match std::fs::read_dir(self.sessions_v1_dir()) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(SessionDirScan {
                    dirs: Vec::new(),
                    complete: true,
                    unreadable_ids: std::collections::HashSet::new(),
                });
            }
            Err(error) => return Err(FleetError::Io(error)),
        };
        let mut dirs = Vec::new();
        let mut complete = true;
        let mut unreadable_ids = std::collections::HashSet::new();
        for entry_res in entries {
            let Ok(entry) = entry_res else {
                complete = false;
                continue;
            };
            let path = entry.path();
            match std::fs::metadata(&path) {
                Ok(meta) if meta.is_dir() => dirs.push(path),
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => {
                    complete = false;
                    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                        unreadable_ids.insert(name.to_string());
                    }
                }
            }
        }
        dirs.sort();
        Ok(SessionDirScan {
            dirs,
            complete,
            unreadable_ids,
        })
    }

    pub async fn discover_session_by_id(
        &self,
        session_id: &str,
    ) -> Result<Option<DiscoveredSession>, FleetError> {
        let session_dir = self.sessions_v1_dir().join(session_id);
        if !session_dir.is_dir() {
            return Ok(None);
        }
        match self.inspect_session_dir(&session_dir).await {
            InspectOutcome::Discovered(session) => Ok(Some(*session)),
            InspectOutcome::Absent | InspectOutcome::Unreadable => Ok(None),
        }
    }

    /// Fast working-set discovery returning a structured report that distinguishes
    /// complete enumeration from I/O or per-session metadata read/parse failures.
    pub async fn discover_active_and_tracked_report(
        &self,
        tracked_session_ids: &std::collections::HashSet<String>,
    ) -> Result<LocalDiscoveryReport, FleetError> {
        let scan = self.session_dirs().await?;
        let mut sessions = Vec::new();
        let mut unreadable_session_ids = scan.unreadable_ids;
        for session_dir in scan.dirs {
            let dir_id = session_dir
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("");
            if !tracked_session_ids.contains(dir_id) {
                match std::fs::metadata(session_dir.join("record.json")) {
                    Ok(meta) if meta.is_file() => {}
                    Ok(_) => continue,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(_) => {
                        if !dir_id.is_empty() {
                            unreadable_session_ids.insert(dir_id.to_string());
                        }
                        continue;
                    }
                }
            }
            match self.inspect_session_dir(&session_dir).await {
                InspectOutcome::Discovered(session) => sessions.push(*session),
                InspectOutcome::Absent => {}
                InspectOutcome::Unreadable => {
                    if !dir_id.is_empty() {
                        unreadable_session_ids.insert(dir_id.to_string());
                    }
                }
            }
        }
        Ok(LocalDiscoveryReport {
            sessions,
            complete: scan.complete,
            unreadable_session_ids,
        })
    }

    /// Fast working-set discovery: inspects only directories that currently have a `record.json`
    /// OR belong to `tracked_session_ids`, avoiding O(N) JSON/scratch scans over hundreds of
    /// historical stopped directories.
    pub async fn discover_active_and_tracked(
        &self,
        tracked_session_ids: &std::collections::HashSet<String>,
    ) -> Result<Vec<DiscoveredSession>, FleetError> {
        Ok(self
            .discover_active_and_tracked_report(tracked_session_ids)
            .await?
            .sessions)
    }

    pub async fn discover_sessions(&self) -> Result<Vec<DiscoveredSession>, FleetError> {
        let scan = self.session_dirs().await?;
        let mut sessions = Vec::new();
        for session_dir in scan.dirs {
            if let InspectOutcome::Discovered(session) = self.inspect_session_dir(&session_dir).await
            {
                sessions.push(*session);
            }
        }
        Ok(sessions)
    }

    pub async fn list_historical_sessions(
        &self,
        query: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Vec<HistoricalSessionEntry>, FleetError> {
        let mut entries = Vec::new();
        for session_dir in self.session_dirs().await?.dirs {
            let session_json_path = session_dir.join("session.json");
            let Ok(raw) = std::fs::read_to_string(&session_json_path) else {
                continue;
            };
            let Ok(value) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let meta = parse_session_file(&value);
            let record = std::fs::read_to_string(session_dir.join("record.json"))
                .ok()
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .map(|value| parse_record_value(&value));
            let token = record
                .as_ref()
                .and_then(|record| record.credential_file_path.as_ref())
                .map(PathBuf::from)
                .or_else(|| {
                    let fallback = session_dir.join("credential.json");
                    fallback.is_file().then_some(fallback)
                })
                .and_then(|path| read_credential_token(&path).ok());
            let is_live = if record.is_some() {
                if let Some(pid) = record.as_ref().and_then(|r| r.pid) {
                    if process_alive(pid) {
                        true
                    } else if let (Some(port), Some(token)) = (
                        record.as_ref().and_then(|record| record.port),
                        token.as_ref(),
                    ) {
                        let client =
                            DaemonClient::new(format!("http://127.0.0.1:{port}"), token.clone());
                        tokio::time::timeout(Duration::from_millis(500), client.get_health())
                            .await
                            .map(|result| result.is_ok())
                            .unwrap_or(false)
                    } else {
                        false
                    }
                } else if let (Some(port), Some(token)) = (
                    record.as_ref().and_then(|record| record.port),
                    token.as_ref(),
                ) {
                    let client =
                        DaemonClient::new(format!("http://127.0.0.1:{port}"), token.clone());
                    tokio::time::timeout(Duration::from_millis(1500), client.get_health())
                        .await
                        .map(|result| result.is_ok())
                        .unwrap_or(false)
                } else {
                    false
                }
            } else {
                false
            };
            let summary = build_session_summary(
                "local",
                None,
                Some(&session_dir),
                Some(&meta),
                record.as_ref(),
                is_live,
            );
            if let Some(query) = query.map(str::trim).filter(|query| !query.is_empty()) {
                if !matches_query(
                    query,
                    &[
                        &summary.title,
                        &summary.project_path,
                        &summary.project_name,
                        &summary.session_id,
                    ],
                ) {
                    continue;
                }
            }
            entries.push(HistoricalSessionEntry {
                host_id: "local".to_string(),
                session_id: summary.session_id,
                project_path: summary.project_path,
                project_name: summary.project_name,
                title: summary.title,
                starred: meta.starred,
                last_active_at: meta
                    .last_activity_at
                    .or_else(|| record.as_ref().and_then(|record| record.last_heartbeat_at.clone()))
                    .or(summary.started_at),
                is_live,
            });
        }
        entries.sort_by(|left, right| {
            right
                .last_active_at
                .cmp(&left.last_active_at)
                .then_with(|| left.title.cmp(&right.title))
                .then_with(|| left.session_id.cmp(&right.session_id))
        });
        if let Some(limit) = limit {
            entries.truncate(limit as usize);
        }
        Ok(entries)
    }

    async fn wait_for_live_session(
        &self,
        session_id: &str,
        timeout: Duration,
    ) -> Result<DiscoveredSession, FleetError> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(discovered) = self.discover_session_by_id(session_id).await? {
                if discovered.summary.lifecycle == SessionLifecycleState::Live {
                    if discovered.session_id() != session_id {
                        return Err(FleetError::Spawn(format!(
                            "discovered session_id '{}' does not match requested session_id '{}'",
                            discovered.session_id(),
                            session_id
                        )));
                    }
                    return Ok(discovered);
                }
            }
            if Instant::now() >= deadline {
                return Err(FleetError::Timeout(format!(
                    "session {session_id} did not become live"
                )));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    pub async fn create_session(
        &self,
        project_path: &Path,
        model: Option<&str>,
        facet: Option<&str>,
        initial_prompt: Option<&str>,
        skills_dir: Option<&Path>,
    ) -> Result<DiscoveredSession, FleetError> {
        let extra_env = self.resolve_missing_child_env().await?;
        let bin = self.resolved_polytoken_bin();
        let mut command = tokio::process::Command::new(&bin);
        self.apply_env(&mut command, &extra_env);
        command
            .arg("--working-dir")
            .arg(project_path)
            .arg("new")
            .arg("--no-attach");
        if let Some(dir) = skills_dir {
            command.arg("--skills-dir").arg(dir);
        }
        if let Some(model) = model {
            command.arg("--model").arg(model);
        }
        if let Some(facet) = facet {
            command.arg("--facet").arg(facet);
        }
        if let Some(prompt) = initial_prompt {
            command.arg("--prompt").arg(prompt);
        }
        let output = command.output().await.map_err(|error| {
            FleetError::Spawn(format!("{} new: {error}", bin.display()))
        })?;
        if !output.status.success() {
            return Err(FleetError::CommandFailed {
                command: format!("{} new --no-attach", bin.display()),
                status: output.status.code(),
                stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
            });
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let session_id = crate::extract_output_field(&stdout, "session_id").ok_or_else(|| {
            FleetError::Spawn(format!(
                "{} new --no-attach did not report a session_id",
                bin.display()
            ))
        })?;
        self.wait_for_live_session(&session_id, Duration::from_secs(10))
            .await
    }

    pub async fn resume_session(&self, session_id: &str) -> Result<DiscoveredSession, FleetError> {
        let extra_env = self.resolve_missing_child_env().await?;
        let bin = self.resolved_polytoken_bin();
        let mut command = tokio::process::Command::new(&bin);
        self.apply_env(&mut command, &extra_env);
        command
            .arg("continue")
            .arg(session_id)
            .arg("--no-attach");
        let output = command.output().await.map_err(|error| {
            FleetError::Spawn(format!("{} continue: {error}", bin.display()))
        })?;
        if !output.status.success() {
            return Err(FleetError::CommandFailed {
                command: format!("{} continue {session_id} --no-attach", bin.display()),
                status: output.status.code(),
                stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
            });
        }
        self.wait_for_live_session(session_id, Duration::from_secs(10))
            .await
    }

    pub async fn export_session(
        &self,
        session_id: &str,
        out_dir: &Path,
        format: ExportSessionFormat,
    ) -> Result<PathBuf, FleetError> {
        let extra_env = self.resolve_missing_child_env().await?;
        std::fs::create_dir_all(out_dir)?;
        let ext = format.file_extension();
        let tmp_path = out_dir.join(format!(
            ".{session_id}.{ext}.tmp-{}",
            uuid::Uuid::new_v4().simple()
        ));
        struct LocalTmpGuard(Option<PathBuf>);
        impl Drop for LocalTmpGuard {
            fn drop(&mut self) {
                if let Some(path) = self.0.take() {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
        let mut tmp_guard = LocalTmpGuard(Some(tmp_path.clone()));

        let bin = self.resolved_polytoken_bin();
        let mut command = tokio::process::Command::new(&bin);
        self.apply_env(&mut command, &extra_env);
        command
            .arg("export-session")
            .arg(session_id)
            .arg("--format")
            .arg(format.as_cli_arg())
            .arg("--output-file")
            .arg(&tmp_path)
            .arg("--force");
        let output = command.output().await.map_err(|error| {
            FleetError::Spawn(format!(
                "{} export-session: {error}",
                bin.display()
            ))
        })?;
        if !output.status.success() {
            return Err(FleetError::CommandFailed {
                command: format!(
                    "{} export-session {session_id} --format {} --output-file {}",
                    bin.display(),
                    format.as_cli_arg(),
                    tmp_path.display()
                ),
                status: output.status.code(),
                stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
            });
        }
        if !tmp_path.is_file() {
            return Err(FleetError::Spawn(format!(
                "export-session did not produce {}",
                tmp_path.display()
            )));
        }
        let final_path = publish_unique_export_file(&tmp_path, out_dir, session_id, ext)?;
        tmp_guard.0 = None;
        Ok(final_path)
    }
}

/// Sanitize a `host_id` (e.g. `"local"`, `"ssh:devbox"`) into a single safe directory name
/// for scoping exported session artifacts under `<state_dir>/exports/<host_dir>/`.
pub fn sanitize_export_host_dir(host_id: &str) -> String {
    let mut sanitized = String::with_capacity(host_id.len());
    for ch in host_id.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '.' || ch == '-' || ch == '_' {
            sanitized.push(ch);
        } else {
            sanitized.push('_');
        }
    }
    while sanitized.contains("..") {
        sanitized = sanitized.replace("..", "_");
    }
    let sanitized = sanitized.trim_start_matches('.').to_string();
    if sanitized.is_empty() {
        "host".to_string()
    } else {
        sanitized
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn path_to_cstring(path: &Path) -> std::io::Result<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(|_| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "path contains interior NUL byte",
        )
    })
}

/// Atomically rename `src` to `dst` without replacing an existing file.
/// Returns `ErrorKind::AlreadyExists` (`EEXIST`) if `dst` already exists,
/// or an unsupported error if the OS/filesystem does not support atomic
/// no-replace rename.
fn rename_noreplace(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let src_c = path_to_cstring(src)?;
        let dst_c = path_to_cstring(dst)?;
        // SAFETY: `src_c` and `dst_c` are valid NUL-terminated C strings.
        let rc = unsafe { libc::renamex_np(src_c.as_ptr(), dst_c.as_ptr(), libc::RENAME_EXCL) };
        if rc == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
    #[cfg(target_os = "linux")]
    {
        let src_c = path_to_cstring(src)?;
        let dst_c = path_to_cstring(dst)?;
        // Linux UAPI `RENAME_NOREPLACE` is 1 across all architectures.
        const RENAME_NOREPLACE: libc::c_uint = 1;
        // SAFETY: `src_c` and `dst_c` are valid NUL-terminated C strings and
        // `SYS_renameat2` accepts `(olddirfd, oldpath, newdirfd, newpath, flags)`.
        let rc = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD,
                src_c.as_ptr(),
                libc::AT_FDCWD,
                dst_c.as_ptr(),
                RENAME_NOREPLACE,
            )
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (src, dst);
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "atomic no-replace rename is not supported on this platform",
        ))
    }
}

fn is_unsupported_rename_error(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::Unsupported {
        return true;
    }
    #[cfg(unix)]
    if let Some(code) = err.raw_os_error() {
        return code == libc::ENOSYS
            || code == libc::ENOTSUP
            || code == libc::EOPNOTSUPP
            || code == libc::EINVAL;
    }
    false
}

fn publish_unique_export_file_with<H, R>(
    tmp_path: &Path,
    out_dir: &Path,
    stem: &str,
    ext: &str,
    mut try_hard_link: H,
    mut try_rename_noreplace: R,
) -> std::io::Result<PathBuf>
where
    H: FnMut(&Path, &Path) -> std::io::Result<()>,
    R: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    let candidate_name = |attempt: u32| -> String {
        if attempt == 0 {
            format!("{stem}.{ext}")
        } else if attempt <= 1000 {
            format!("{stem}-{}.{ext}", attempt + 1)
        } else {
            let suffix = &uuid::Uuid::new_v4().simple().to_string()[..8];
            format!("{stem}-{suffix}.{ext}")
        }
    };

    let mut hard_link_unsupported = false;
    for attempt in 0..1005 {
        let dest = out_dir.join(candidate_name(attempt));
        if !hard_link_unsupported {
            match try_hard_link(tmp_path, &dest) {
                Ok(()) => {
                    let _ = std::fs::remove_file(tmp_path);
                    return Ok(dest);
                }
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(err) if err.kind() == std::io::ErrorKind::Unsupported => {
                    hard_link_unsupported = true;
                }
                Err(err) => return Err(err),
            }
        }

        match try_rename_noreplace(tmp_path, &dest) {
            Ok(()) => return Ok(dest),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) if is_unsupported_rename_error(&err) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Unsupported,
                    format!(
                        "filesystem does not support atomic non-clobbering export publish (hard_link and atomic no-replace rename both unsupported: {err})"
                    ),
                ));
            }
            Err(err) => return Err(err),
        }
    }

    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "could not allocate unique filename for session export",
    ))
}

/// Atomically publish a completed temp export file into `out_dir` without clobbering
/// existing files, appending `-2`, `-3`, ... (and finally a random suffix) on collision.
pub fn publish_unique_export_file(
    tmp_path: &Path,
    out_dir: &Path,
    stem: &str,
    ext: &str,
) -> std::io::Result<PathBuf> {
    publish_unique_export_file_with(
        tmp_path,
        out_dir,
        stem,
        ext,
        |src, dst| std::fs::hard_link(src, dst),
        rename_noreplace,
    )
}

fn is_subsequence(needle: &str, haystack: &str) -> bool {
    let mut haystack_chars = haystack.chars();
    needle
        .chars()
        .all(|needle_char| haystack_chars.any(|hay_char| hay_char == needle_char))
}

fn matches_query(query: &str, fields: &[&str]) -> bool {
    let needle = query.to_ascii_lowercase();
    let haystack = fields
        .iter()
        .map(|field| field.to_ascii_lowercase())
        .collect::<Vec<_>>()
        .join(" ");
    haystack.contains(&needle) || is_subsequence(&needle, &haystack)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn apply_env_strips_ambient_config_vars_when_data_override_has_no_config_override() {
        let provider = LocalHostProvider::new("/tmp/iso-data", "/usr/bin/true")
            .with_data_dir_override(true);
        let mut cmd = tokio::process::Command::new("/usr/bin/true");
        provider.apply_env(&mut cmd, &BTreeMap::new());
        let envs: Vec<(&OsStr, Option<&OsStr>)> = cmd.as_std().get_envs().collect();
        assert!(
            envs.contains(&(OsStr::new("POLYTOKEN_CONFIG_PATH"), None)),
            "POLYTOKEN_CONFIG_PATH must be explicitly removed; got {envs:?}"
        );
        assert!(
            envs.contains(&(OsStr::new("POLYTOKEN_CONFIG_DIR"), None)),
            "POLYTOKEN_CONFIG_DIR must be explicitly removed; got {envs:?}"
        );
        assert!(envs.contains(&(
            OsStr::new("POLYTOKEN_DATA_PATH"),
            Some(OsStr::new("/tmp/iso-data"))
        )));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn create_session_fails_loudly_when_session_id_missing_even_with_live_sessions() {
        use std::os::unix::fs::PermissionsExt;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        use uuid::Uuid;

        struct TempDir(PathBuf);
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        let root = TempDir(
            std::env::temp_dir().join(format!("pt-fleet-local-create-{}", Uuid::new_v4().simple())),
        );
        let data_dir = root.0.join("data");
        let project_dir = root.0.join("project");
        std::fs::create_dir_all(&data_dir).expect("create data dir");
        std::fs::create_dir_all(&project_dir).expect("create project dir");

        let token = "test-live-token";
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind health listener");
        let port = listener.local_addr().expect("local_addr").port();
        let health_handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = stream.read(&mut buf).await;
                    let body = r#"{"status":"ok"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let write_live_session = |sid: &str| {
            let sdir = data_dir.join("sessions-v1").join(sid);
            std::fs::create_dir_all(&sdir).expect("create session dir");
            let cred_path = sdir.join("credential.json");
            std::fs::write(
                &cred_path,
                serde_json::json!({
                    "version": 1,
                    "kind": "polytoken-daemon-credential",
                    "token": token,
                })
                .to_string(),
            )
            .expect("write cred");
            std::fs::write(
                sdir.join("session.json"),
                serde_json::json!({
                    "session_id": sid,
                    "project_path": project_dir.to_string_lossy(),
                    "title": format!("Session {sid}"),
                })
                .to_string(),
            )
            .expect("write session.json");
            std::fs::write(
                sdir.join("record.json"),
                serde_json::json!({
                    "session_id": sid,
                    "pid": std::process::id(),
                    "port": port,
                    "started_at": "2026-12-20T00:00:00Z",
                    "project_path": project_dir.to_string_lossy(),
                    "credential_file_path": cred_path.to_string_lossy(),
                })
                .to_string(),
            )
            .expect("write record.json");
        };

        // Pre-existing live session in data_dir.
        write_live_session("existing-live-sess");

        // Fake polytoken that exits 0 and even creates a new live session dir, but omits session_id from stdout.
        let fake_missing_bin = root.0.join("polytoken-missing-id");
        let missing_script = format!(
            "#!/bin/sh\nset -eu\nSDIR=\"$POLYTOKEN_DATA_PATH/sessions-v1/unreported-new-sess\"\nmkdir -p \"$SDIR\"\nprintf '{{\"version\":1,\"kind\":\"polytoken-daemon-credential\",\"token\":\"{token}\"}}\\n' > \"$SDIR/credential.json\"\nprintf '{{\"session_id\":\"unreported-new-sess\",\"project_path\":\"{proj}\",\"title\":\"Unreported\"}}\\n' > \"$SDIR/session.json\"\nprintf '{{\"session_id\":\"unreported-new-sess\",\"pid\":{pid},\"port\":{port},\"started_at\":\"2026-12-20T00:00:00Z\",\"project_path\":\"{proj}\",\"credential_file_path\":\"'\"$SDIR\"'/credential.json\"}}\\n' > \"$SDIR/record.json\"\necho \"port={port}\"\n",
            token = token,
            proj = project_dir.display(),
            pid = std::process::id(),
            port = port,
        );
        std::fs::write(&fake_missing_bin, missing_script).expect("write fake bin");
        std::fs::set_permissions(&fake_missing_bin, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake bin");

        let provider_missing = LocalHostProvider::new(&data_dir, &fake_missing_bin)
            .with_data_dir_override(true);
        let err = provider_missing
            .create_session(&project_dir, None, None, None, None)
            .await
            .expect_err("create_session must fail loudly when session_id is missing from stdout");
        match err {
            FleetError::Spawn(msg) => {
                assert!(
                    msg.contains("session_id"),
                    "error message should mention session_id, got: {msg}"
                );
            }
            other => panic!("expected FleetError::Spawn, got: {other:?}"),
        }

        // Also verify happy path returns full DiscoveredSession (record + token intact).
        let fake_ok_bin = root.0.join("polytoken-ok");
        let ok_script = format!(
            "#!/bin/sh\nset -eu\nSDIR=\"$POLYTOKEN_DATA_PATH/sessions-v1/reported-new-sess\"\nmkdir -p \"$SDIR\"\nprintf '{{\"version\":1,\"kind\":\"polytoken-daemon-credential\",\"token\":\"{token}\"}}\\n' > \"$SDIR/credential.json\"\nprintf '{{\"session_id\":\"reported-new-sess\",\"project_path\":\"{proj}\",\"title\":\"Reported\"}}\\n' > \"$SDIR/session.json\"\nprintf '{{\"session_id\":\"reported-new-sess\",\"pid\":{pid},\"port\":{port},\"started_at\":\"2026-12-20T00:00:00Z\",\"project_path\":\"{proj}\",\"credential_file_path\":\"'\"$SDIR\"'/credential.json\"}}\\n' > \"$SDIR/record.json\"\necho \"session_id=reported-new-sess\"\n",
            token = token,
            proj = project_dir.display(),
            pid = std::process::id(),
            port = port,
        );
        std::fs::write(&fake_ok_bin, ok_script).expect("write ok bin");
        std::fs::set_permissions(&fake_ok_bin, std::fs::Permissions::from_mode(0o755))
            .expect("chmod ok bin");

        let provider_ok = LocalHostProvider::new(&data_dir, &fake_ok_bin)
            .with_data_dir_override(true);
        let discovered = provider_ok
            .create_session(&project_dir, None, None, None, None)
            .await
            .expect("create_session should succeed when session_id is printed");
        assert_eq!(discovered.session_id(), "reported-new-sess");
        assert_eq!(discovered.port(), Some(port));
        assert_eq!(discovered.pid(), Some(std::process::id()));
        assert_eq!(
            discovered
                .record
                .as_ref()
                .and_then(|r| r.started_at.as_deref()),
            Some("2026-12-20T00:00:00Z")
        );
        assert!(discovered.token.is_some());

        health_handle.abort();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn create_session_rejects_mismatched_discovered_session_id() {
        use std::os::unix::fs::PermissionsExt;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        use uuid::Uuid;

        struct TempDir(PathBuf);
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        let root = TempDir(std::env::temp_dir().join(format!(
            "pt-fleet-local-mismatch-{}",
            Uuid::new_v4().simple()
        )));
        let data_dir = root.0.join("data");
        let project_dir = root.0.join("project");
        std::fs::create_dir_all(&data_dir).expect("create data dir");
        std::fs::create_dir_all(&project_dir).expect("create project dir");

        let token = "test-mismatch-token";
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind health listener");
        let port = listener.local_addr().expect("local_addr").port();
        let health_handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = stream.read(&mut buf).await;
                    let body = r#"{"status":"ok"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        // Directory is named `requested-sess`, but record.json and session.json claim `different-sess`.
        let fake_bin = root.0.join("polytoken-mismatch");
        let script = format!(
            "#!/bin/sh\nset -eu\nSDIR=\"$POLYTOKEN_DATA_PATH/sessions-v1/requested-sess\"\nmkdir -p \"$SDIR\"\nprintf '{{\"version\":1,\"kind\":\"polytoken-daemon-credential\",\"token\":\"{token}\"}}\\n' > \"$SDIR/credential.json\"\nprintf '{{\"session_id\":\"different-sess\",\"project_path\":\"{proj}\",\"title\":\"Mismatched\"}}\\n' > \"$SDIR/session.json\"\nprintf '{{\"session_id\":\"different-sess\",\"pid\":{pid},\"port\":{port},\"started_at\":\"2026-12-20T00:00:00Z\",\"project_path\":\"{proj}\",\"credential_file_path\":\"'\"$SDIR\"'/credential.json\"}}\\n' > \"$SDIR/record.json\"\necho \"session_id=requested-sess port={port}\"\n",
            token = token,
            proj = project_dir.display(),
            pid = std::process::id(),
            port = port,
        );
        std::fs::write(&fake_bin, script).expect("write fake bin");
        std::fs::set_permissions(&fake_bin, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake bin");

        let provider =
            LocalHostProvider::new(&data_dir, &fake_bin).with_data_dir_override(true);
        let err = provider
            .create_session(&project_dir, None, None, None, None)
            .await
            .expect_err("create_session must reject mismatched record/session ID");
        match err {
            FleetError::Spawn(msg) => {
                assert!(
                    msg.contains("different-sess") && msg.contains("requested-sess"),
                    "error message should mention both discovered and requested IDs, got: {msg}"
                );
            }
            other => panic!("expected FleetError::Spawn, got: {other:?}"),
        }

        health_handle.abort();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn export_session_passes_format_and_extension_for_html_and_tar() {
        use std::os::unix::fs::PermissionsExt;
        use uuid::Uuid;

        struct TempDir(PathBuf);
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        let root = TempDir(std::env::temp_dir().join(format!(
            "pt-fleet-local-export-{}",
            Uuid::new_v4().simple()
        )));
        let data_dir = root.0.join("data");
        let export_dir = root.0.join("exports");
        let args_log = root.0.join("args.log");
        std::fs::create_dir_all(&data_dir).expect("create data dir");

        let fake_bin = root.0.join("polytoken-export");
        let script = format!(
            r#"#!/bin/sh
set -eu
printf '%s\n' "$*" >> "{log}"
OUT=""
while [ "$#" -gt 0 ]; do
    if [ "$1" = "--output-file" ]; then
        OUT="$2"
        shift 2
    else
        shift
    fi
done
printf 'exported\n' > "$OUT"
"#,
            log = args_log.display(),
        );
        std::fs::write(&fake_bin, script).expect("write fake bin");
        std::fs::set_permissions(&fake_bin, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake bin");

        let provider =
            LocalHostProvider::new(&data_dir, &fake_bin).with_data_dir_override(true);

        let html_path = provider
            .export_session("sess-exp-1", &export_dir, ExportSessionFormat::Html)
            .await
            .expect("html export should succeed");
        assert_eq!(html_path, export_dir.join("sess-exp-1.html"));
        assert!(html_path.is_file());

        // Second HTML export of the same session must not clobber the first.
        let html_path_2 = provider
            .export_session("sess-exp-1", &export_dir, ExportSessionFormat::Html)
            .await
            .expect("second html export should succeed");
        assert_eq!(html_path_2, export_dir.join("sess-exp-1-2.html"));
        assert!(html_path.is_file());
        assert!(html_path_2.is_file());

        let tar_path = provider
            .export_session("sess-exp-1", &export_dir, ExportSessionFormat::Tar)
            .await
            .expect("tar export should succeed");
        assert_eq!(tar_path, export_dir.join("sess-exp-1.tar.gz"));
        assert!(tar_path.is_file());

        let logged = std::fs::read_to_string(&args_log).expect("read args log");
        let lines: Vec<&str> = logged.lines().collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[0].starts_with("export-session sess-exp-1 --format html --output-file "));
        assert!(lines[0].ends_with(" --force"));
        assert!(lines[1].starts_with("export-session sess-exp-1 --format html --output-file "));
        assert!(lines[2].starts_with("export-session sess-exp-1 --format tar --output-file "));
        // Ensure no temp files remain in export_dir.
        let mut names: Vec<String> = std::fs::read_dir(&export_dir)
            .expect("read export_dir")
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(
            names,
            vec![
                "sess-exp-1-2.html".to_string(),
                "sess-exp-1.html".to_string(),
                "sess-exp-1.tar.gz".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn discover_active_and_tracked_report_tracks_unreadable_metadata_and_missing_root() {
        use std::collections::HashSet;
        use uuid::Uuid;

        let root = std::env::temp_dir().join(format!(
            "pt-fleet-local-report-{}",
            Uuid::new_v4().simple()
        ));
        let provider = LocalHostProvider::with_default_bin(&root);

        // Missing sessions-v1 is treated as a complete empty scan.
        let empty = provider
            .discover_active_and_tracked_report(&HashSet::new())
            .await
            .expect("missing sessions-v1 should succeed");
        assert!(empty.complete);
        assert!(empty.sessions.is_empty());
        assert!(empty.unreadable_session_ids.is_empty());

        // Populate one readable session and one with corrupt session.json.
        let ok_dir = root.join("sessions-v1").join("sess-ok");
        let corrupt_dir = root.join("sessions-v1").join("sess-corrupt");
        std::fs::create_dir_all(&ok_dir).expect("create ok_dir");
        std::fs::create_dir_all(&corrupt_dir).expect("create corrupt_dir");
        std::fs::write(
            ok_dir.join("session.json"),
            r#"{"session_id":"sess-ok","project_path":"/tmp/p","title":"OK"}"#,
        )
        .expect("write ok session.json");
        std::fs::write(corrupt_dir.join("session.json"), "{truncated json")
            .expect("write corrupt session.json");

        let tracked: HashSet<String> = ["sess-ok", "sess-corrupt"]
            .into_iter()
            .map(str::to_string)
            .collect();
        let report = provider
            .discover_active_and_tracked_report(&tracked)
            .await
            .expect("scan with corrupt session should succeed");
        assert!(report.complete);
        assert_eq!(report.sessions.len(), 1);
        assert_eq!(report.sessions[0].session_id(), "sess-ok");
        assert!(
            report.unreadable_session_ids.contains("sess-corrupt"),
            "corrupt session must be reported as unreadable: {:?}",
            report.unreadable_session_ids
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let sessions_v1 = root.join("sessions-v1");
            std::fs::set_permissions(&sessions_v1, std::fs::Permissions::from_mode(0o000))
                .expect("chmod 000 sessions-v1");
            let err = provider
                .discover_active_and_tracked_report(&tracked)
                .await
                .expect_err("unreadable sessions-v1 must return Err");
            assert!(matches!(err, FleetError::Io(_)));
            std::fs::set_permissions(&sessions_v1, std::fs::Permissions::from_mode(0o755))
                .expect("restore sessions-v1 perms");
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn export_session_publish_fallback_uses_atomic_noreplace_rename_and_fails_closed_when_unsupported() {
        use uuid::Uuid;

        let root = std::env::temp_dir().join(format!(
            "pt-fleet-export-fallback-{}",
            Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&root).expect("create root");

        let unsupported_hard_link = |_src: &Path, _dst: &Path| {
            Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "hard links unsupported",
            ))
        };

        // 1. When hard_link returns Unsupported, atomic no-replace rename publishes
        //    to the first free candidate and retries on EEXIST without clobbering.
        let tmp1 = root.join(".export-1.tmp");
        std::fs::write(&tmp1, b"first-export").expect("write tmp1");
        let dest1 = publish_unique_export_file_with(
            &tmp1,
            &root,
            "sess-fb",
            "html",
            unsupported_hard_link,
            rename_noreplace,
        )
        .expect("first fallback publish should succeed");
        assert_eq!(dest1, root.join("sess-fb.html"));
        assert!(!tmp1.exists());
        assert_eq!(std::fs::read(&dest1).unwrap(), b"first-export");

        let tmp2 = root.join(".export-2.tmp");
        std::fs::write(&tmp2, b"second-export").expect("write tmp2");
        let dest2 = publish_unique_export_file_with(
            &tmp2,
            &root,
            "sess-fb",
            "html",
            unsupported_hard_link,
            rename_noreplace,
        )
        .expect("second fallback publish should retry on EEXIST");
        assert_eq!(dest2, root.join("sess-fb-2.html"));
        assert!(!tmp2.exists());
        assert_eq!(
            std::fs::read(&dest1).unwrap(),
            b"first-export",
            "existing export must not be clobbered"
        );
        assert_eq!(std::fs::read(&dest2).unwrap(), b"second-export");

        // 2. When both hard_link and atomic no-replace rename are unsupported,
        //    publish must fail closed rather than falling back to a racy rename.
        let tmp3 = root.join(".export-3.tmp");
        std::fs::write(&tmp3, b"third-export").expect("write tmp3");
        let err = publish_unique_export_file_with(
            &tmp3,
            &root,
            "sess-fail-closed",
            "html",
            unsupported_hard_link,
            |_src, _dst| {
                Err(std::io::Error::new(
                    std::io::ErrorKind::Unsupported,
                    "rename_noreplace unsupported",
                ))
            },
        )
        .expect_err("must fail closed when both primitives are unsupported");
        assert_eq!(err.kind(), std::io::ErrorKind::Unsupported);
        assert!(
            !root.join("sess-fail-closed.html").exists(),
            "destination must not be created on fail-closed"
        );
        assert!(tmp3.exists(), "temp file remains untouched on fail-closed");

        let _ = std::fs::remove_dir_all(&root);
    }
}

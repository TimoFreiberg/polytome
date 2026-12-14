//! Working-set session management, verified two-stage archive shutdown and undo.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use pt_bridge::{
    ArchiveRejectReason, ArchiveRiskSummary, ArchiveSessionResponse, ArchiveStopOutcome,
    ArchivedSessionEntry, SessionActivitySummary, SessionLifecycleState, SessionSummary,
    UndoArchiveSessionResponse, WarmCacheStatus,
};
use pt_client::{now_ms, ClientError, DaemonClient, ZeroizingToken};
use uuid::Uuid;

use crate::error::FleetError;
use crate::local::{DiscoveredSession, LocalHostProvider, SessionRecord};

#[derive(Debug, Clone)]
struct ManagedSession {
    summary: SessionSummary,
    record: Option<SessionRecord>,
    token: Option<ZeroizingToken>,
}

fn job_is_active(status: &str) -> bool {
    matches!(
        status.to_ascii_lowercase().as_str(),
        "running"
            | "queued"
            | "reserved"
            | "pending"
            | "starting"
            | "reconnecting"
            | "in_progress"
            | "stopping"
    )
}

fn plural(count: usize) -> &'static str {
    if count == 1 {
        ""
    } else {
        "s"
    }
}

#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if result == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(not(unix))]
fn process_alive(pid: u32) -> bool {
    let _ = pid;
    true
}

struct ShutdownVerification {
    outcome: ArchiveStopOutcome,
    detail: Option<String>,
}

fn empty_risk() -> ArchiveRiskSummary {
    ArchiveRiskSummary {
        requires_double_confirm: false,
        at_risk_items: Vec::new(),
    }
}

fn empty_activity() -> SessionActivitySummary {
    SessionActivitySummary {
        turn_in_flight: false,
        active_job_count: 0,
        active_service_count: 0,
        waiting_interrogative: None,
        unread_completion: false,
        discreet_error: None,
    }
}

/// Manages the active working set and recent archives.
#[derive(Debug, Clone)]
pub struct FleetManager {
    local: LocalHostProvider,
    managed: HashMap<String, ManagedSession>,
    order: Vec<String>,
    archived_recent: Vec<ArchivedSessionEntry>,
    archived_managed: HashMap<String, ManagedSession>,
}

impl FleetManager {
    pub fn new(local: LocalHostProvider) -> Self {
        Self {
            local,
            managed: HashMap::new(),
            order: Vec::new(),
            archived_recent: Vec::new(),
            archived_managed: HashMap::new(),
        }
    }

    pub fn local_provider(&self) -> &LocalHostProvider {
        &self.local
    }

    fn managed_from_discovered(discovered: DiscoveredSession) -> ManagedSession {
        ManagedSession {
            summary: discovered.summary,
            record: discovered.record,
            token: discovered.token,
        }
    }

    pub fn upsert_discovered(&mut self, discovered: DiscoveredSession) {
        let key = discovered.summary.session_key.clone();
        let managed = Self::managed_from_discovered(discovered);
        if self.managed.contains_key(&key) {
            self.managed.insert(key, managed);
        } else {
            self.order.push(key.clone());
            self.managed.insert(key, managed);
        }
    }

    /// Rediscover live local sessions and merge them into the working set.
    pub async fn refresh_from_local(&mut self) -> Result<Vec<SessionSummary>, FleetError> {
        let discovered = self.local.discover_sessions().await?;
        for session in discovered {
            if session.summary.lifecycle == SessionLifecycleState::Live {
                self.upsert_discovered(session);
            }
        }
        Ok(self.sessions())
    }

    pub fn sessions(&self) -> Vec<SessionSummary> {
        self.order
            .iter()
            .filter_map(|key| self.managed.get(key).map(|managed| managed.summary.clone()))
            .collect()
    }

    pub fn archived_recent(&self) -> Vec<ArchivedSessionEntry> {
        self.archived_recent.clone()
    }

    pub fn session(&self, session_key: &str) -> Option<&SessionSummary> {
        self.managed.get(session_key).map(|managed| &managed.summary)
    }

    fn client_for(&self, managed: &ManagedSession) -> Option<DaemonClient> {
        let port = managed.record.as_ref().and_then(|record| record.port)?;
        let token = managed.token.clone()?;
        Some(DaemonClient::new(format!("http://127.0.0.1:{port}"), token))
    }

    async fn live_risk_for(
        client: &DaemonClient,
    ) -> Result<Option<ArchiveRiskSummary>, FleetError> {
        let alive = match tokio::time::timeout(Duration::from_secs(2), client.get_health()).await {
            Ok(Ok(_)) => true,
            Ok(Err(ClientError::Transport(_))) => false,
            Ok(Err(_)) => true,
            Err(_) => true,
        };
        if !alive {
            return Ok(None);
        }
        let state = tokio::time::timeout(Duration::from_secs(3), client.get_state())
            .await
            .map_err(|_| FleetError::Timeout("state query timed out".to_string()))??;
        let jobs = tokio::time::timeout(Duration::from_secs(3), client.get_jobs())
            .await
            .map_err(|_| FleetError::Timeout("jobs query timed out".to_string()))??;

        let mut at_risk_items = Vec::new();
        if state.value.turn_in_flight {
            at_risk_items.push("active turn".to_string());
        }
        let pending = state.value.pending_interrogatives.len();
        if pending > 0 {
            at_risk_items.push(format!(
                "{pending} pending interrogative{}",
                plural(pending)
            ));
        }
        let active_jobs = jobs
            .iter()
            .filter(|job| job_is_active(&job.status) && job.job_kind != "service")
            .count();
        if active_jobs > 0 {
            at_risk_items.push(format!("{active_jobs} running job{}", plural(active_jobs)));
        }
        let active_services = jobs
            .iter()
            .filter(|job| job_is_active(&job.status) && job.job_kind == "service")
            .count();
        if active_services > 0 {
            at_risk_items.push(format!(
                "{active_services} active service{}",
                plural(active_services)
            ));
        }
        Ok(Some(ArchiveRiskSummary {
            requires_double_confirm: !at_risk_items.is_empty(),
            at_risk_items,
        }))
    }

    pub async fn compute_archive_risk(
        &self,
        session_key: &str,
    ) -> Result<ArchiveRiskSummary, FleetError> {
        let managed = self
            .managed
            .get(session_key)
            .ok_or_else(|| FleetError::UnknownSession(session_key.to_string()))?;
        let Some(client) = self.client_for(managed) else {
            return Ok(empty_risk());
        };
        match Self::live_risk_for(&client).await? {
            Some(risk) => Ok(risk),
            None => Ok(empty_risk()),
        }
    }

    async fn verify_shutdown(
        client: &DaemonClient,
        pid: Option<u32>,
        timeout: Duration,
    ) -> ShutdownVerification {
        let deadline = Instant::now() + timeout;
        let (last_health_alive, last_pid_alive) = loop {
            let health_alive =
                match tokio::time::timeout(Duration::from_millis(400), client.get_health()).await {
                    Ok(Ok(_)) => true,
                    Ok(Err(ClientError::Transport(_))) => false,
                    Ok(Err(_)) => true,
                    Err(_) => true,
                };
            let pid_alive = pid.map(process_alive).unwrap_or(false);
            if !health_alive && !pid_alive {
                return ShutdownVerification {
                    outcome: ArchiveStopOutcome::Stopped,
                    detail: None,
                };
            }
            if Instant::now() >= deadline {
                break (health_alive, pid_alive);
            }
            tokio::time::sleep(Duration::from_millis(60)).await;
        };
        if last_health_alive {
            let detail = match pid {
                Some(pid) => {
                    format!("daemon still responds to /health after terminate (pid {pid})")
                }
                None => "daemon still responds to /health after terminate".to_string(),
            };
            ShutdownVerification {
                outcome: ArchiveStopOutcome::StopFailed,
                detail: Some(detail),
            }
        } else {
            let detail = match pid {
                Some(pid) if last_pid_alive => {
                    format!("daemon /health stopped responding but process {pid} is still alive")
                }
                _ => "daemon shutdown could not be verified".to_string(),
            };
            ShutdownVerification {
                outcome: ArchiveStopOutcome::StopUncertain,
                detail: Some(detail),
            }
        }
    }

    pub async fn archive_session(
        &mut self,
        session_key: &str,
        confirmed_active_work: bool,
    ) -> Result<ArchiveSessionResponse, FleetError> {
        let managed = self
            .managed
            .get(session_key)
            .cloned()
            .ok_or_else(|| FleetError::UnknownSession(session_key.to_string()))?;
        let client = self.client_for(&managed);

        let (stop_outcome, stop_detail) = if let Some(client) = client {
            match Self::live_risk_for(&client).await? {
                None => (ArchiveStopOutcome::Stopped, None),
                Some(risk) => {
                    if !confirmed_active_work && risk.requires_double_confirm {
                        if let Some(entry) = self.managed.get_mut(session_key) {
                            entry.summary.archive_risk = risk.clone();
                        }
                        let session = self
                            .managed
                            .get(session_key)
                            .map(|entry| entry.summary.clone())
                            .ok_or_else(|| FleetError::UnknownSession(session_key.to_string()))?;
                        return Ok(ArchiveSessionResponse::ActiveWorkUnconfirmed {
                            reason: ArchiveRejectReason::ActiveWorkUnconfirmed,
                            archive_risk: risk,
                            session,
                        });
                    }
                    let terminate_error = match tokio::time::timeout(
                        Duration::from_secs(3),
                        client.terminate(),
                    )
                    .await
                    {
                        Ok(Ok(_)) => None,
                        Ok(Err(error)) => Some(error.to_string()),
                        Err(_) => Some("terminate request timed out".to_string()),
                    };
                    let verification = Self::verify_shutdown(
                        &client,
                        managed.record.as_ref().and_then(|record| record.pid),
                        Duration::from_secs(5),
                    )
                    .await;
                    let detail = match verification.outcome {
                        ArchiveStopOutcome::Stopped => None,
                        _ => match (verification.detail, terminate_error) {
                            (Some(detail), Some(error)) => {
                                Some(format!("{detail}; terminate error: {error}"))
                            }
                            (Some(detail), None) => Some(detail),
                            (None, Some(error)) => Some(error),
                            (None, None) => None,
                        },
                    };
                    (verification.outcome, detail)
                }
            }
        } else {
            (ArchiveStopOutcome::Stopped, None)
        };

        let undo_token = Uuid::new_v4().to_string();
        let summary = managed.summary.clone();
        let archived = ArchivedSessionEntry {
            undo_token: undo_token.clone(),
            session_key: summary.session_key.clone(),
            host_id: summary.host_id.clone(),
            session_id: summary.session_id.clone(),
            project_path: summary.project_path.clone(),
            project_name: summary.project_name.clone(),
            title: summary.title.clone(),
            archived_at_ms: now_ms(),
            stop_outcome,
            stop_detail,
        };
        self.archived_recent.insert(0, archived.clone());
        self.archived_managed.insert(undo_token, managed);
        self.managed.remove(session_key);
        self.order.retain(|key| key != session_key);
        Ok(ArchiveSessionResponse::Accepted {
            archived,
            sessions: self.sessions(),
            archived_recent: self.archived_recent(),
        })
    }

    pub async fn undo_archive_session(
        &mut self,
        undo_token: &str,
    ) -> Result<UndoArchiveSessionResponse, FleetError> {
        let Some(position) = self
            .archived_recent
            .iter()
            .position(|entry| entry.undo_token == undo_token)
        else {
            return Err(FleetError::UnknownArchiveToken(undo_token.to_string()));
        };
        let entry = self.archived_recent.remove(position);
        let mut managed = self
            .archived_managed
            .remove(undo_token)
            .unwrap_or_else(|| ManagedSession {
                summary: SessionSummary {
                    session_key: entry.session_key.clone(),
                    host_id: entry.host_id.clone(),
                    remote_host_label: None,
                    session_id: entry.session_id.clone(),
                    project_path: entry.project_path.clone(),
                    project_name: entry.project_name.clone(),
                    title: entry.title.clone(),
                    starred: false,
                    started_at: None,
                    lifecycle: SessionLifecycleState::Stopped,
                    activity: empty_activity(),
                    warm_cache: WarmCacheStatus::UnknownOrCold { pause_reason: None },
                    archive_risk: empty_risk(),
                },
                record: None,
                token: None,
            });
        managed.summary.session_key = entry.session_key.clone();
        managed.summary.host_id = entry.host_id.clone();
        managed.summary.session_id = entry.session_id.clone();
        managed.summary.project_path = entry.project_path.clone();
        managed.summary.project_name = entry.project_name.clone();
        managed.summary.title = entry.title.clone();
        managed.summary.lifecycle = SessionLifecycleState::Stopped;
        managed.summary.activity = empty_activity();
        managed.summary.warm_cache = WarmCacheStatus::UnknownOrCold { pause_reason: None };
        managed.summary.archive_risk = empty_risk();
        let restored_session = managed.summary.clone();
        let key = restored_session.session_key.clone();
        if !self.order.contains(&key) {
            self.order.push(key.clone());
        }
        self.managed.insert(key, managed);
        Ok(UndoArchiveSessionResponse {
            restored_session,
            sessions: self.sessions(),
            archived_recent: self.archived_recent(),
        })
    }
}

//! Working-set session management, verified two-stage archive shutdown and undo.

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;

use pt_bridge::{
    ArchiveRejectReason, ArchiveRiskSummary, ArchiveSessionResponse, ArchiveStopOutcome,
    ArchivedSessionEntry, SessionActivitySummary, SessionLifecycleState, SessionSummary,
    UndoArchiveSessionResponse, WarmCacheStatus,
};
use pt_client::{now_ms, DaemonClient, ZeroizingToken};
use uuid::Uuid;

use crate::archive::{
    execute_archive_decision, inspect_local_daemon_presence, query_live_archive_risk,
    ArchiveDecision, HostDaemonPresence,
};
use crate::error::FleetError;
use crate::local::{DiscoveredSession, LocalHostProvider, SessionRecord};

#[derive(Debug, Clone)]
struct ManagedSession {
    summary: SessionSummary,
    session_dir: Option<PathBuf>,
    record: Option<SessionRecord>,
    token: Option<ZeroizingToken>,
}

fn empty_risk() -> ArchiveRiskSummary {
    ArchiveRiskSummary {
        requires_double_confirm: false,
        at_risk_items: Vec::new(),
    }
}

fn empty_activity() -> SessionActivitySummary {
    SessionActivitySummary::default()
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
            session_dir: Some(discovered.session_dir),
            record: discovered.record,
            token: discovered.token,
        }
    }

    pub fn upsert_discovered(&mut self, discovered: DiscoveredSession) {
        let key = discovered.summary.session_key.clone();
        let mut managed = Self::managed_from_discovered(discovered);
        if let Some(previous) = self.managed.get(&key) {
            managed.summary.last_user_prompt_at_ms = managed
                .summary
                .last_user_prompt_at_ms
                .max(previous.summary.last_user_prompt_at_ms);
        } else {
            self.order.push(key.clone());
        }
        self.managed.insert(key, managed);
    }

    /// Rediscover live local sessions and merge them into the working set.
    pub async fn refresh_from_local(&mut self) -> Result<Vec<SessionSummary>, FleetError> {
        let tracked: std::collections::HashSet<String> = self
            .managed
            .values()
            .map(|m| m.summary.session_id.clone())
            .collect();
        let discovered = self.local.discover_active_and_tracked(&tracked).await?;
        for session in discovered {
            if session.summary.lifecycle == SessionLifecycleState::Live
                || self.managed.contains_key(&session.summary.session_key)
            {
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

    pub async fn compute_archive_risk(
        &self,
        session_key: &str,
    ) -> Result<ArchiveRiskSummary, FleetError> {
        let managed = self
            .managed
            .get(session_key)
            .ok_or_else(|| FleetError::UnknownSession(session_key.to_string()))?;
        if let Some(client) = self.client_for(managed) {
            if let Ok(risk) = query_live_archive_risk(&client).await {
                return Ok(risk);
            }
        }
        match inspect_local_daemon_presence(
            managed.session_dir.as_deref(),
            managed.record.as_ref(),
        )
        .await
        {
            HostDaemonPresence::ConfirmedAbsent => Ok(empty_risk()),
            HostDaemonPresence::Present { detail } | HostDaemonPresence::Unknown { detail } => {
                Ok(ArchiveRiskSummary {
                    requires_double_confirm: true,
                    at_risk_items: vec![format!("inaccessible daemon ({detail})")],
                })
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
        let session_dir = managed.session_dir.clone();
        let fallback_record = managed.record.clone();

        let decision = execute_archive_decision(
            Ok(client.as_ref()),
            confirmed_active_work,
            Duration::from_secs(5),
            || {
                let dir = session_dir.clone();
                let rec = fallback_record.clone();
                async move {
                    inspect_local_daemon_presence(dir.as_deref(), rec.as_ref()).await
                }
            },
        )
        .await;

        match decision {
            ArchiveDecision::RejectUnconfirmed {
                risk,
                discreet_error,
            } => {
                if let Some(entry) = self.managed.get_mut(session_key) {
                    entry.summary.archive_risk = risk.clone();
                    if let Some(err) = discreet_error {
                        entry.summary.activity.discreet_error = Some(err);
                    }
                }
                let session = self
                    .managed
                    .get(session_key)
                    .map(|entry| entry.summary.clone())
                    .ok_or_else(|| FleetError::UnknownSession(session_key.to_string()))?;
                Ok(ArchiveSessionResponse::ActiveWorkUnconfirmed {
                    reason: ArchiveRejectReason::ActiveWorkUnconfirmed,
                    archive_risk: risk,
                    session,
                })
            }
            ArchiveDecision::StopNotConfirmed { outcome, detail } => {
                if let Some(entry) = self.managed.get_mut(session_key) {
                    entry.summary.activity.discreet_error = Some(detail.clone());
                    entry.summary.archive_risk = ArchiveRiskSummary {
                        requires_double_confirm: true,
                        at_risk_items: vec![format!("shutdown unconfirmed ({detail})")],
                    };
                }
                let summary = managed.summary;
                let archived = ArchivedSessionEntry {
                    undo_token: String::new(),
                    session_key: summary.session_key,
                    host_id: summary.host_id,
                    session_id: summary.session_id,
                    project_path: summary.project_path,
                    project_name: summary.project_name,
                    title: summary.title,
                    archived_at_ms: now_ms(),
                    stop_outcome: outcome,
                    stop_detail: Some(detail),
                };
                Ok(ArchiveSessionResponse::Accepted {
                    archived,
                    sessions: self.sessions(),
                    archived_recent: self.archived_recent(),
                })
            }
            ArchiveDecision::ArchivedStopped => {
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
                    stop_outcome: ArchiveStopOutcome::Stopped,
                    stop_detail: None,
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
        }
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
        let mut managed =
            self.archived_managed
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
                        last_active_at_ms: u64::try_from(entry.archived_at_ms).ok(),
                        last_user_prompt_at_ms: None,
                        latest_fyi: None,
                        harness_type: None,
                        lifecycle: SessionLifecycleState::Stopped,
                        activity: empty_activity(),
                        warm_cache: WarmCacheStatus::UnknownOrCold { pause_reason: None },
                        archive_risk: empty_risk(),
                    },
                    session_dir: None,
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

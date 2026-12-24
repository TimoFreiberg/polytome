//! Durable client store and sidebar membership store persisted under the state directory.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};

use anyhow::{Context, Result};
use pt_bridge::{
    ClientStoreNamespace, ClientStoreSnapshot, EvidenceEntry, PartialClientPreferences,
    RecentProjectEntry, SshHostConfig, StoreRecoveryWarning,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};

pub const CURRENT_STORE_SCHEMA_VERSION: u64 = 1;

enum PartitionReadOutcome<T> {
    Loaded(T),
    Missing,
    Malformed,
}

fn check_schema_version(value: &Value, path: &Path, label: &str) -> Result<bool> {
    let Some(obj) = value.as_object() else {
        return Ok(true);
    };
    let Some(version_val) = obj.get("schema_version") else {
        return Ok(true);
    };
    match version_val.as_u64() {
        Some(v) if v == CURRENT_STORE_SCHEMA_VERSION => Ok(true),
        Some(v) if v > CURRENT_STORE_SCHEMA_VERSION => Err(anyhow::anyhow!(
            "unsupported {label} schema_version {v} in {} (maximum supported: {CURRENT_STORE_SCHEMA_VERSION})",
            path.display()
        )),
        _ => Ok(false),
    }
}

fn read_json_partition<T: serde::de::DeserializeOwned>(
    path: &Path,
    label: &str,
    strip_schema_version: bool,
) -> Result<PartitionReadOutcome<T>> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(PartitionReadOutcome::Missing);
        }
        Err(error) => {
            return Err(error).with_context(|| format!("read {label} {}", path.display()));
        }
    };
    let mut value: Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(_) => return Ok(PartitionReadOutcome::Malformed),
    };
    if !check_schema_version(&value, path, label)? {
        return Ok(PartitionReadOutcome::Malformed);
    }
    if strip_schema_version {
        if let Some(obj) = value.as_object_mut() {
            obj.remove("schema_version");
        }
    }
    match serde_json::from_value::<T>(value) {
        Ok(parsed) => Ok(PartitionReadOutcome::Loaded(parsed)),
        Err(_) => Ok(PartitionReadOutcome::Malformed),
    }
}

fn quarantine_corrupt_file(path: &Path, label: &str) -> Result<PathBuf> {
    let parent = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("{label} path has no parent directory"))?;
    let stem = path
        .file_stem()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("store");
    let ts_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let unique = uuid::Uuid::new_v4().simple();
    let quarantine_path = parent.join(format!("{stem}.corrupt-{ts_secs}-{unique}.json"));

    std::fs::rename(path, &quarantine_path).with_context(|| {
        format!(
            "quarantine corrupt {label} from {} to {} (refusing to overwrite original file)",
            path.display(),
            quarantine_path.display()
        )
    })?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&quarantine_path, std::fs::Permissions::from_mode(0o600))
            .with_context(|| {
                format!(
                    "chmod 0600 quarantined {label} {}",
                    quarantine_path.display()
                )
            })?;
    }

    Ok(quarantine_path)
}

fn atomic_write_0600(target_path: &Path, label: &str, bytes: &[u8]) -> Result<()> {
    let parent = target_path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("{label} path has no parent directory"))?;
    std::fs::create_dir_all(parent)
        .with_context(|| format!("create state directory {}", parent.display()))?;
    let file_name = target_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("store.json");
    let temp_path = parent.join(format!(
        "{file_name}.tmp-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let write_result: Result<()> = (|| {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts
            .open(&temp_path)
            .with_context(|| format!("create temporary {label} {}", temp_path.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))
                .with_context(|| format!("chmod {label} {}", temp_path.display()))?;
        }
        file.write_all(bytes)
            .with_context(|| format!("write temporary {label} {}", temp_path.display()))?;
        file.sync_all()
            .with_context(|| format!("sync temporary {label} {}", temp_path.display()))?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&temp_path);
        return Err(error);
    }
    if let Err(error) = std::fs::rename(&temp_path, target_path) {
        let _ = std::fs::remove_file(&temp_path);
        return Err(error)
            .with_context(|| format!("replace {label} {}", target_path.display()));
    }
    Ok(())
}

#[derive(Debug, Clone, Default, Deserialize)]
struct LegacyClientStoreFile {
    #[serde(flatten)]
    snapshot: ClientStoreSnapshot,
    #[serde(default)]
    session_evidence: BTreeMap<String, Vec<EvidenceEntry>>,
}

/// Loads and atomically persists `client-store.json` and `session-evidence.json`
/// in the state directory.
pub struct ClientStore {
    path: PathBuf,
    evidence_path: PathBuf,
    snapshot: ClientStoreSnapshot,
    session_evidence: BTreeMap<String, Vec<EvidenceEntry>>,
    recovery_warnings: Vec<StoreRecoveryWarning>,
}

impl ClientStore {
    /// Load the store from `state_dir`, falling back to defaults when absent.
    ///
    /// Malformed JSON partitions are quarantined independently with `0600` permissions
    /// and reset to clean defaults with a structured [`StoreRecoveryWarning`].
    /// Permission, I/O, and unsupported `schema_version` errors fail load without
    /// quarantining or overwriting the file.
    ///
    /// Transparently migrates any legacy `session_evidence` embedded in `client-store.json`
    /// into `session-evidence.json` when the separate evidence partition does not yet exist.
    pub fn load(state_dir: &Path) -> Result<Self> {
        Self::load_with_quarantine(state_dir, quarantine_corrupt_file)
    }

    fn load_with_quarantine<F>(state_dir: &Path, quarantine: F) -> Result<Self>
    where
        F: Fn(&Path, &str) -> Result<PathBuf>,
    {
        let path = state_dir.join("client-store.json");
        let evidence_path = state_dir.join("session-evidence.json");

        let client_outcome =
            read_json_partition::<LegacyClientStoreFile>(&path, "client store", false)?;
        let evidence_outcome = read_json_partition::<BTreeMap<String, Vec<EvidenceEntry>>>(
            &evidence_path,
            "session evidence",
            true,
        )?;

        let mut recovery_warnings = Vec::new();
        let legacy = match client_outcome {
            PartitionReadOutcome::Loaded(parsed) => parsed,
            PartitionReadOutcome::Missing => LegacyClientStoreFile::default(),
            PartitionReadOutcome::Malformed => {
                let quarantine_path = quarantine(&path, "client store")?;
                let quarantine_str = quarantine_path.to_string_lossy().into_owned();
                recovery_warnings.push(StoreRecoveryWarning {
                    affected_data: "client_store".to_string(),
                    message: format!(
                        "Client preferences and drafts (client-store.json) were corrupted and reset to defaults. The unreadable file was quarantined at {quarantine_str}."
                    ),
                    quarantine_path: quarantine_str,
                });
                LegacyClientStoreFile::default()
            }
        };

        let session_evidence = match evidence_outcome {
            PartitionReadOutcome::Loaded(parsed) => parsed,
            PartitionReadOutcome::Missing => {
                if !legacy.session_evidence.is_empty() {
                    let bytes = serde_json::to_vec_pretty(&legacy.session_evidence)
                        .context("serialize migrated session evidence")?;
                    atomic_write_0600(&evidence_path, "session evidence", &bytes)?;
                }
                legacy.session_evidence
            }
            PartitionReadOutcome::Malformed => {
                let quarantine_path = quarantine(&evidence_path, "session evidence")?;
                let quarantine_str = quarantine_path.to_string_lossy().into_owned();
                recovery_warnings.push(StoreRecoveryWarning {
                    affected_data: "session_evidence".to_string(),
                    message: format!(
                        "Session file evidence (session-evidence.json) was corrupted and reset to empty. The unreadable file was quarantined at {quarantine_str}."
                    ),
                    quarantine_path: quarantine_str,
                });
                BTreeMap::new()
            }
        };

        Ok(Self {
            path,
            evidence_path,
            snapshot: legacy.snapshot,
            session_evidence,
            recovery_warnings,
        })
    }

    pub fn recovery_warnings(&self) -> &[StoreRecoveryWarning] {
        &self.recovery_warnings
    }

    pub fn snapshot(&self) -> ClientStoreSnapshot {
        self.snapshot.clone()
    }

    pub fn ssh_hosts(&self) -> Vec<SshHostConfig> {
        self.snapshot.preferences.ssh_hosts.clone()
    }

    pub fn session_evidence(&self, session_key: &str) -> Vec<EvidenceEntry> {
        self.session_evidence
            .get(session_key)
            .cloned()
            .unwrap_or_default()
    }

    pub fn set_session_evidence(
        &mut self,
        session_key: &str,
        entries: Vec<EvidenceEntry>,
    ) -> Result<()> {
        let mut next = self.session_evidence.clone();
        if entries.is_empty() {
            if next.remove(session_key).is_none() {
                return Ok(());
            }
        } else {
            if next.get(session_key) == Some(&entries) {
                return Ok(());
            }
            next.insert(session_key.to_string(), entries);
        }
        self.commit_evidence(next)
    }

    /// Insert or remove a namespaced entry, then persist `client-store.json`
    /// without cloning or serializing `session_evidence`.
    pub fn put_entry(
        &mut self,
        namespace: ClientStoreNamespace,
        key: String,
        value: Option<Value>,
    ) -> Result<()> {
        let mut next = self.snapshot.clone();
        let map = match namespace {
            ClientStoreNamespace::PromptDrafts => &mut next.prompt_drafts,
            ClientStoreNamespace::InterviewDrafts => &mut next.interview_drafts,
            ClientStoreNamespace::ViewStrips => &mut next.view_strips,
            ClientStoreNamespace::WorkbenchTabs => &mut next.workbench_tabs,
        };
        match value {
            Some(value) => {
                map.insert(key, value);
            }
            None => {
                map.remove(&key);
            }
        }
        self.commit_snapshot(next)
    }

    /// Merge partial preferences into the store, persisting to disk before updating memory.
    pub fn save_preferences(&mut self, partial: PartialClientPreferences) -> Result<()> {
        let mut next = self.snapshot.clone();
        let preferences = &mut next.preferences;
        if let Some(theme_id) = partial.theme_id {
            let trimmed = theme_id.trim();
            preferences.theme_id = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            };
        }
        if let Some(theme_variant) = partial.theme_variant {
            let trimmed = theme_variant.trim();
            preferences.theme_variant = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            };
        }
        if let Some(keymap_overrides) = partial.keymap_overrides {
            preferences.keymap_overrides = keymap_overrides;
        }
        if let Some(ssh_hosts) = partial.ssh_hosts {
            preferences.ssh_hosts = ssh_hosts;
        }
        if let Some(project_roots) = partial.project_roots {
            let cleaned: Vec<String> = project_roots
                .into_iter()
                .map(|r| r.trim().to_string())
                .filter(|r| !r.is_empty())
                .collect();
            preferences.project_roots = cleaned;
        }
        if let Some(recent_projects) = partial.recent_projects {
            preferences.recent_projects = recent_projects;
        }
        if let Some(pinned_projects) = partial.pinned_projects {
            let mut cleaned = Vec::new();
            for project in pinned_projects {
                let trimmed = project.trim();
                if !trimmed.is_empty() && !cleaned.iter().any(|existing| existing == trimmed) {
                    cleaned.push(trimmed.to_string());
                }
            }
            preferences.pinned_projects = cleaned;
        }
        if let Some(font_size_px) = partial.font_size_px {
            preferences.font_size_px = Some(font_size_px.clamp(12, 24));
        }
        if let Some(mode) = partial.notifications_turn_mode {
            let normalized = match mode.trim() {
                "off" => "off",
                "always" => "always",
                _ => "unfocused",
            };
            preferences.notifications_turn_mode = Some(normalized.to_string());
        }
        if let Some(enabled) = partial.notifications_permissions_enabled {
            preferences.notifications_permissions_enabled = Some(enabled);
        }
        if let Some(enabled) = partial.notifications_questions_enabled {
            preferences.notifications_questions_enabled = Some(enabled);
        }
        if let Some(sound) = partial.notifications_sound {
            let normalized = match sound.trim() {
                "none" => "none",
                "Glass" => "Glass",
                "Ping" => "Ping",
                "Pop" => "Pop",
                "Purr" => "Purr",
                "Tink" => "Tink",
                "Basso" => "Basso",
                _ => "default",
            };
            preferences.notifications_sound = Some(normalized.to_string());
        }
        if let Some(prevent_sleep) = partial.prevent_sleep_while_running {
            preferences.prevent_sleep_while_running = Some(prevent_sleep);
        }
        self.commit_snapshot(next)
    }

    pub fn record_recent_project(
        &mut self,
        host_id: &str,
        project_path: &str,
        project_name: &str,
        at_ms: i64,
    ) -> Result<()> {
        let mut next = self.snapshot.clone();
        let recents = &mut next.preferences.recent_projects;
        recents.retain(|r| !(r.host_id == host_id && r.project_path == project_path));
        recents.insert(
            0,
            RecentProjectEntry {
                host_id: host_id.to_string(),
                project_path: project_path.to_string(),
                project_name: project_name.to_string(),
                last_used_at_ms: at_ms,
            },
        );
        if recents.len() > 60 {
            recents.truncate(60);
        }
        self.commit_snapshot(next)
    }

    fn commit_snapshot(&mut self, next: ClientStoreSnapshot) -> Result<()> {
        let bytes =
            serde_json::to_vec_pretty(&next).context("serialize client store snapshot")?;
        atomic_write_0600(&self.path, "client store", &bytes)?;
        self.snapshot = next;
        Ok(())
    }

    fn commit_evidence(&mut self, next: BTreeMap<String, Vec<EvidenceEntry>>) -> Result<()> {
        let bytes =
            serde_json::to_vec_pretty(&next).context("serialize session evidence")?;
        atomic_write_0600(&self.evidence_path, "session evidence", &bytes)?;
        self.session_evidence = next;
        Ok(())
    }
}

#[derive(Debug, Clone)]
struct ClientStoreReadCache {
    snapshot: ClientStoreSnapshot,
    session_evidence: BTreeMap<String, Vec<EvidenceEntry>>,
}

enum StoreWriteOp {
    PutEntry {
        namespace: ClientStoreNamespace,
        key: String,
        value: Option<Value>,
        reply: oneshot::Sender<Result<()>>,
    },
    SavePreferences {
        partial: PartialClientPreferences,
        reply: oneshot::Sender<Result<()>>,
    },
    RecordRecentProject {
        host_id: String,
        project_path: String,
        project_name: String,
        at_ms: i64,
        reply: oneshot::Sender<Result<()>>,
    },
    SetSessionEvidence {
        session_key: String,
        entries: Vec<EvidenceEntry>,
        reply: oneshot::Sender<Result<()>>,
    },
}

fn run_store_worker(
    mut store: ClientStore,
    cache: Arc<StdMutex<ClientStoreReadCache>>,
    mut rx: mpsc::UnboundedReceiver<StoreWriteOp>,
) {
    while let Some(op) = rx.blocking_recv() {
        match op {
            StoreWriteOp::PutEntry {
                namespace,
                key,
                value,
                reply,
            } => {
                let res = store.put_entry(namespace, key, value);
                if res.is_ok() {
                    if let Ok(mut guard) = cache.lock() {
                        guard.snapshot = store.snapshot();
                    }
                }
                let _ = reply.send(res);
            }
            StoreWriteOp::SavePreferences { partial, reply } => {
                let res = store.save_preferences(partial);
                if res.is_ok() {
                    if let Ok(mut guard) = cache.lock() {
                        guard.snapshot = store.snapshot();
                    }
                }
                let _ = reply.send(res);
            }
            StoreWriteOp::RecordRecentProject {
                host_id,
                project_path,
                project_name,
                at_ms,
                reply,
            } => {
                let res =
                    store.record_recent_project(&host_id, &project_path, &project_name, at_ms);
                if res.is_ok() {
                    if let Ok(mut guard) = cache.lock() {
                        guard.snapshot = store.snapshot();
                    }
                }
                let _ = reply.send(res);
            }
            StoreWriteOp::SetSessionEvidence {
                session_key,
                entries,
                reply,
            } => {
                let res = store.set_session_evidence(&session_key, entries);
                if res.is_ok() {
                    let updated = store.session_evidence(&session_key);
                    if let Ok(mut guard) = cache.lock() {
                        if updated.is_empty() {
                            guard.session_evidence.remove(&session_key);
                        } else {
                            guard.session_evidence.insert(session_key, updated);
                        }
                    }
                }
                let _ = reply.send(res);
            }
        }
    }
}

/// Async handle to [`ClientStore`] that serves reads from an in-memory cache and
/// serializes all blocking disk writes on a dedicated `spawn_blocking` worker in FIFO order.
///
/// Failed writes leave both the worker's authoritative store and the read cache unchanged.
pub struct AsyncClientStore {
    cache: Arc<StdMutex<ClientStoreReadCache>>,
    tx: mpsc::UnboundedSender<StoreWriteOp>,
    recovery_warnings: Vec<StoreRecoveryWarning>,
}

impl AsyncClientStore {
    pub async fn load(state_dir: PathBuf) -> Result<Self> {
        let store = tokio::task::spawn_blocking(move || ClientStore::load(&state_dir))
            .await
            .context("client store load task failed")??;
        Ok(Self::from_store(store))
    }

    pub fn from_store(store: ClientStore) -> Self {
        let recovery_warnings = store.recovery_warnings.clone();
        let cache = Arc::new(StdMutex::new(ClientStoreReadCache {
            snapshot: store.snapshot.clone(),
            session_evidence: store.session_evidence.clone(),
        }));
        let (tx, rx) = mpsc::unbounded_channel();
        let worker_cache = Arc::clone(&cache);
        tokio::task::spawn_blocking(move || run_store_worker(store, worker_cache, rx));
        Self {
            cache,
            tx,
            recovery_warnings,
        }
    }

    pub fn recovery_warnings(&self) -> &[StoreRecoveryWarning] {
        &self.recovery_warnings
    }

    pub fn snapshot(&self) -> ClientStoreSnapshot {
        self.cache
            .lock()
            .map(|guard| guard.snapshot.clone())
            .unwrap_or_default()
    }

    pub fn ssh_hosts(&self) -> Vec<SshHostConfig> {
        self.cache
            .lock()
            .map(|guard| guard.snapshot.preferences.ssh_hosts.clone())
            .unwrap_or_default()
    }

    pub fn session_evidence(&self, session_key: &str) -> Vec<EvidenceEntry> {
        self.cache
            .lock()
            .ok()
            .and_then(|guard| guard.session_evidence.get(session_key).cloned())
            .unwrap_or_default()
    }

    pub async fn put_entry(
        &self,
        namespace: ClientStoreNamespace,
        key: String,
        value: Option<Value>,
    ) -> Result<()> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(StoreWriteOp::PutEntry {
                namespace,
                key,
                value,
                reply,
            })
            .map_err(|_| anyhow::anyhow!("client store persistence worker stopped"))?;
        rx.await
            .map_err(|_| anyhow::anyhow!("client store persistence worker dropped reply"))?
    }

    pub async fn save_preferences(&self, partial: PartialClientPreferences) -> Result<()> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(StoreWriteOp::SavePreferences { partial, reply })
            .map_err(|_| anyhow::anyhow!("client store persistence worker stopped"))?;
        rx.await
            .map_err(|_| anyhow::anyhow!("client store persistence worker dropped reply"))?
    }

    pub async fn record_recent_project(
        &self,
        host_id: String,
        project_path: String,
        project_name: String,
        at_ms: i64,
    ) -> Result<()> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(StoreWriteOp::RecordRecentProject {
                host_id,
                project_path,
                project_name,
                at_ms,
                reply,
            })
            .map_err(|_| anyhow::anyhow!("client store persistence worker stopped"))?;
        rx.await
            .map_err(|_| anyhow::anyhow!("client store persistence worker dropped reply"))?
    }

    pub async fn set_session_evidence(
        &self,
        session_key: String,
        entries: Vec<EvidenceEntry>,
    ) -> Result<()> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(StoreWriteOp::SetSessionEvidence {
                session_key,
                entries,
                reply,
            })
            .map_err(|_| anyhow::anyhow!("client store persistence worker stopped"))?;
        rx.await
            .map_err(|_| anyhow::anyhow!("client store persistence worker dropped reply"))?
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ArchivedMembershipEntry {
    #[serde(default)]
    pub archived_daemon_signature: Option<String>,
    #[serde(default)]
    pub archived_at_ms: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SidebarMembershipSnapshot {
    #[serde(default)]
    pub working_order: Vec<String>,
    #[serde(default)]
    pub working_set: BTreeSet<String>,
    #[serde(default)]
    pub archived: BTreeMap<String, ArchivedMembershipEntry>,
}

/// Durable sidebar working-set and archive membership persisted separately from short-lived Undo.
pub struct SidebarMembershipStore {
    path: PathBuf,
    snapshot: SidebarMembershipSnapshot,
    dirty: bool,
    recovery_warnings: Vec<StoreRecoveryWarning>,
}

impl SidebarMembershipStore {
    pub fn load(state_dir: &Path) -> Result<Self> {
        Self::load_with_quarantine(state_dir, quarantine_corrupt_file)
    }

    fn load_with_quarantine<F>(state_dir: &Path, quarantine: F) -> Result<Self>
    where
        F: Fn(&Path, &str) -> Result<PathBuf>,
    {
        let path = state_dir.join("sidebar-membership.json");
        let outcome = read_json_partition::<SidebarMembershipSnapshot>(
            &path,
            "sidebar membership",
            false,
        )?;
        let mut recovery_warnings = Vec::new();
        let snapshot = match outcome {
            PartitionReadOutcome::Loaded(parsed) => parsed,
            PartitionReadOutcome::Missing => SidebarMembershipSnapshot::default(),
            PartitionReadOutcome::Malformed => {
                let quarantine_path = quarantine(&path, "sidebar membership")?;
                let quarantine_str = quarantine_path.to_string_lossy().into_owned();
                recovery_warnings.push(StoreRecoveryWarning {
                    affected_data: "sidebar_membership".to_string(),
                    message: format!(
                        "Sidebar session membership (sidebar-membership.json) was corrupted and reset to empty. Live sessions will be rediscovered automatically without resuming stopped sessions. The unreadable file was quarantined at {quarantine_str}."
                    ),
                    quarantine_path: quarantine_str,
                });
                SidebarMembershipSnapshot::default()
            }
        };
        Ok(Self {
            path,
            snapshot,
            dirty: false,
            recovery_warnings,
        })
    }

    pub fn recovery_warnings(&self) -> &[StoreRecoveryWarning] {
        &self.recovery_warnings
    }

    pub fn snapshot(&self) -> &SidebarMembershipSnapshot {
        &self.snapshot
    }

    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    pub fn flush_if_dirty(&mut self) -> Result<()> {
        if !self.dirty {
            return Ok(());
        }
        self.save()?;
        self.dirty = false;
        Ok(())
    }

    pub fn admit_working(&mut self, session_key: &str) -> Result<()> {
        let before = self.snapshot.clone();
        self.snapshot.archived.remove(session_key);
        self.snapshot.working_set.insert(session_key.to_string());
        if !self.snapshot.working_order.iter().any(|k| k == session_key) {
            self.snapshot.working_order.push(session_key.to_string());
        }
        if self.snapshot != before {
            self.dirty = true;
        }
        self.flush_if_dirty()
    }

    pub fn record_archived(
        &mut self,
        session_key: &str,
        daemon_signature: Option<String>,
        archived_at_ms: i64,
    ) -> Result<()> {
        let before = self.snapshot.clone();
        self.snapshot.working_set.remove(session_key);
        self.snapshot.working_order.retain(|k| k != session_key);
        self.snapshot.archived.insert(
            session_key.to_string(),
            ArchivedMembershipEntry {
                archived_daemon_signature: daemon_signature,
                archived_at_ms,
            },
        );
        if self.snapshot != before {
            self.dirty = true;
        }
        self.flush_if_dirty()
    }

    pub fn apply_batch_updates(
        &mut self,
        admitted: &[String],
        removed_missing: &[String],
        current_order: &[String],
    ) -> Result<()> {
        let before = self.snapshot.clone();
        for key in removed_missing {
            self.snapshot.working_set.remove(key);
            self.snapshot.working_order.retain(|k| k != key);
        }
        for key in admitted {
            self.snapshot.archived.remove(key);
            self.snapshot.working_set.insert(key.clone());
            if !self.snapshot.working_order.contains(key) {
                self.snapshot.working_order.push(key.clone());
            }
        }
        if !current_order.is_empty() || self.snapshot.working_set.is_empty() {
            let mut next_order: Vec<String> = current_order
                .iter()
                .filter(|k| self.snapshot.working_set.contains(*k))
                .cloned()
                .collect();
            for key in &self.snapshot.working_order {
                if self.snapshot.working_set.contains(key) && !next_order.contains(key) {
                    next_order.push(key.clone());
                }
            }
            self.snapshot.working_order = next_order;
        }
        if self.snapshot != before {
            self.dirty = true;
        }
        self.flush_if_dirty()
    }

    fn save(&self) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(&self.snapshot)
            .context("serialize sidebar membership snapshot")?;
        atomic_write_0600(&self.path, "sidebar membership", &bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn client_store_loads_legacy_json_without_workbench_tabs_and_persists_new_entries() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-compat-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let legacy = json!({
            "prompt_drafts": { "local:abc": { "text": "hello" } },
            "interview_drafts": {},
            "view_strips": { "local:abc": { "ids": ["chat"], "widths": {} } },
            "preferences": { "theme_id": "default" }
        });
        std::fs::write(
            dir.join("client-store.json"),
            serde_json::to_vec_pretty(&legacy).expect("serialize legacy"),
        )
        .expect("write legacy store");

        let mut store = ClientStore::load(&dir).expect("load legacy client store");
        assert!(store.snapshot().workbench_tabs.is_empty());
        assert!(store.session_evidence("local:abc").is_empty());
        assert_eq!(
            store.snapshot().prompt_drafts["local:abc"]["text"],
            "hello"
        );

        let entry = EvidenceEntry {
            call_id: Some("call-1".to_string()),
            prompt_id: Some("p1".to_string()),
            turn_index: 0,
            kind: pt_bridge::EvidenceKind::Write,
            abs_path: "/tmp/repo/a.rs".to_string(),
            diff_preview: None,
            subagent_id: None,
        };
        store
            .set_session_evidence("local:abc", vec![entry.clone()])
            .expect("persist session_evidence");

        store
            .put_entry(
                ClientStoreNamespace::WorkbenchTabs,
                "local:abc".to_string(),
                Some(json!({
                    "open": true,
                    "active_tab_id": "jj",
                    "tabs": [{ "id": "jj", "kind": "diff", "title": "Diff", "scroll_top": 42 }]
                })),
            )
            .expect("persist workbench_tabs");

        let reloaded = ClientStore::load(&dir).expect("reload store");
        assert_eq!(
            reloaded.snapshot().workbench_tabs["local:abc"]["active_tab_id"],
            "jj"
        );
        assert_eq!(reloaded.session_evidence("local:abc"), vec![entry]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn client_store_persists_pinned_projects_and_loads_legacy_without_field() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-pinned-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let legacy = json!({
            "prompt_drafts": {},
            "interview_drafts": {},
            "view_strips": {},
            "preferences": { "theme_id": "default" }
        });
        std::fs::write(
            dir.join("client-store.json"),
            serde_json::to_vec_pretty(&legacy).expect("serialize legacy"),
        )
        .expect("write legacy store");

        let mut store = ClientStore::load(&dir).expect("load legacy store without pinned_projects");
        assert!(store.snapshot().preferences.pinned_projects.is_empty());

        store
            .save_preferences(PartialClientPreferences {
                pinned_projects: Some(vec![
                    "local:/tmp/beta".to_string(),
                    " local:/tmp/alpha ".to_string(),
                    "local:/tmp/beta".to_string(),
                    "   ".to_string(),
                ]),
                ..PartialClientPreferences::default()
            })
            .expect("save pinned_projects");

        let reloaded = ClientStore::load(&dir).expect("reload store with pinned_projects");
        assert_eq!(
            reloaded.snapshot().preferences.pinned_projects,
            vec!["local:/tmp/beta", "local:/tmp/alpha"]
        );

        let mut store2 = reloaded;
        store2
            .save_preferences(PartialClientPreferences {
                pinned_projects: Some(vec![]),
                ..PartialClientPreferences::default()
            })
            .expect("clear pinned_projects");
        let cleared = ClientStore::load(&dir).expect("reload cleared store");
        assert!(cleared.snapshot().preferences.pinned_projects.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn client_store_persists_and_clamps_font_size_px() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-font-size-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let mut store = ClientStore::load(&dir).expect("load fresh store");
        assert_eq!(store.snapshot().preferences.font_size_px, None);

        store
            .save_preferences(PartialClientPreferences {
                font_size_px: Some(18),
                ..PartialClientPreferences::default()
            })
            .expect("save valid font_size_px");
        let reloaded = ClientStore::load(&dir).expect("reload valid font_size_px");
        assert_eq!(reloaded.snapshot().preferences.font_size_px, Some(18));

        let mut store_low = reloaded;
        store_low
            .save_preferences(PartialClientPreferences {
                font_size_px: Some(6),
                ..PartialClientPreferences::default()
            })
            .expect("save low font_size_px");
        let reloaded_low = ClientStore::load(&dir).expect("reload low font_size_px");
        assert_eq!(reloaded_low.snapshot().preferences.font_size_px, Some(12));

        let mut store_high = reloaded_low;
        store_high
            .save_preferences(PartialClientPreferences {
                font_size_px: Some(99),
                ..PartialClientPreferences::default()
            })
            .expect("save high font_size_px");
        let reloaded_high = ClientStore::load(&dir).expect("reload high font_size_px");
        assert_eq!(reloaded_high.snapshot().preferences.font_size_px, Some(24));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn client_store_persists_notification_and_prevent_sleep_preferences() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-notif-sleep-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let mut store = ClientStore::load(&dir).expect("load fresh store");
        let prefs = &store.snapshot().preferences;
        assert_eq!(prefs.notifications_turn_mode, None);
        assert_eq!(prefs.notifications_permissions_enabled, None);
        assert_eq!(prefs.notifications_questions_enabled, None);
        assert_eq!(prefs.notifications_sound, None);
        assert_eq!(prefs.prevent_sleep_while_running, None);

        store
            .save_preferences(PartialClientPreferences {
                notifications_turn_mode: Some("always".to_string()),
                notifications_permissions_enabled: Some(false),
                notifications_questions_enabled: Some(true),
                notifications_sound: Some("Glass".to_string()),
                prevent_sleep_while_running: Some(true),
                ..PartialClientPreferences::default()
            })
            .expect("save notification & sleep prefs");

        let mut reloaded = ClientStore::load(&dir).expect("reload prefs");
        let prefs = &reloaded.snapshot().preferences;
        assert_eq!(prefs.notifications_turn_mode.as_deref(), Some("always"));
        assert_eq!(prefs.notifications_permissions_enabled, Some(false));
        assert_eq!(prefs.notifications_questions_enabled, Some(true));
        assert_eq!(prefs.notifications_sound.as_deref(), Some("Glass"));
        assert_eq!(prefs.prevent_sleep_while_running, Some(true));

        // Unknown values normalize safely to defaults without wiping unrelated fields.
        reloaded
            .save_preferences(PartialClientPreferences {
                notifications_turn_mode: Some("invalid".to_string()),
                notifications_sound: Some("rm -rf /".to_string()),
                prevent_sleep_while_running: Some(false),
                ..PartialClientPreferences::default()
            })
            .expect("save normalized prefs");
        let reloaded2 = ClientStore::load(&dir).expect("reload normalized prefs");
        let prefs2 = &reloaded2.snapshot().preferences;
        assert_eq!(prefs2.notifications_turn_mode.as_deref(), Some("unfocused"));
        assert_eq!(prefs2.notifications_permissions_enabled, Some(false));
        assert_eq!(prefs2.notifications_questions_enabled, Some(true));
        assert_eq!(prefs2.notifications_sound.as_deref(), Some("default"));
        assert_eq!(prefs2.prevent_sleep_while_running, Some(false));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn client_store_persists_and_clears_theme_preferences() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-theme-prefs-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let mut store = ClientStore::load(&dir).expect("load fresh store");
        assert_eq!(store.snapshot().preferences.theme_id, None);
        assert_eq!(store.snapshot().preferences.theme_variant, None);

        store
            .save_preferences(PartialClientPreferences {
                theme_id: Some("rose-pine".to_string()),
                theme_variant: Some("light".to_string()),
                ..PartialClientPreferences::default()
            })
            .expect("save theme prefs");

        let mut reloaded = ClientStore::load(&dir).expect("reload theme prefs");
        assert_eq!(
            reloaded.snapshot().preferences.theme_id.as_deref(),
            Some("rose-pine")
        );
        assert_eq!(
            reloaded.snapshot().preferences.theme_variant.as_deref(),
            Some("light")
        );

        // Sending empty strings clears saved overrides so Polytoken config takes over.
        reloaded
            .save_preferences(PartialClientPreferences {
                theme_id: Some(String::new()),
                theme_variant: Some(String::new()),
                ..PartialClientPreferences::default()
            })
            .expect("clear theme prefs");

        let reloaded2 = ClientStore::load(&dir).expect("reload cleared theme prefs");
        assert_eq!(reloaded2.snapshot().preferences.theme_id, None);
        assert_eq!(reloaded2.snapshot().preferences.theme_variant, None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_save_preferences_leaves_in_memory_preferences_untouched() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-failed-save-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let mut store = ClientStore::load(&dir).expect("load fresh store");
        store
            .save_preferences(PartialClientPreferences {
                theme_id: Some("rose-pine".to_string()),
                font_size_px: Some(15),
                ..PartialClientPreferences::default()
            })
            .expect("initial save succeeds");

        // Replace target file with a directory so atomic rename fails reliably.
        let store_path = dir.join("client-store.json");
        std::fs::remove_file(&store_path).expect("remove initial store file");
        std::fs::create_dir(&store_path).expect("create blocking directory at store path");

        let err = store.save_preferences(PartialClientPreferences {
            theme_id: Some("broken-theme".to_string()),
            font_size_px: Some(22),
            ..PartialClientPreferences::default()
        });
        assert!(err.is_err(), "save_preferences must fail when target is a directory");

        // In-memory preferences must remain at the last persisted state.
        let mem = store.snapshot().preferences;
        assert_eq!(mem.theme_id.as_deref(), Some("rose-pine"));
        assert_eq!(mem.font_size_px, Some(15));

        // Remove the blocking directory and perform an unrelated store write;
        // the failed preference mutation must NOT leak onto disk.
        std::fs::remove_dir(&store_path).expect("remove blocking directory");
        store
            .put_entry(
                ClientStoreNamespace::PromptDrafts,
                "draft-1".to_string(),
                Some(serde_json::json!("hello")),
            )
            .expect("unrelated store write succeeds");

        let reloaded = ClientStore::load(&dir).expect("reload store after unrelated write");
        assert_eq!(
            reloaded.snapshot().preferences.theme_id.as_deref(),
            Some("rose-pine")
        );
        assert_eq!(reloaded.snapshot().preferences.font_size_px, Some(15));
        assert_eq!(
            reloaded.snapshot().prompt_drafts.get("draft-1"),
            Some(&serde_json::json!("hello"))
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_0600_creates_private_file_and_leaves_no_temp_files() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-atomic-0600-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let target = dir.join("secret.json");

        atomic_write_0600(&target, "test secret", b"{\"ok\":true}").expect("atomic write");
        assert_eq!(std::fs::read(&target).expect("read target"), b"{\"ok\":true}");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&target)
                .expect("stat target")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "target file must be 0600, got {mode:o}");
        }

        let entries: Vec<String> = std::fs::read_dir(&dir)
            .expect("read dir")
            .map(|e| e.expect("entry").file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["secret.json".to_string()]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_evidence_is_partitioned_and_migrates_legacy_client_store() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-evidence-partition-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let legacy_entry = EvidenceEntry {
            call_id: Some("call-legacy".to_string()),
            prompt_id: Some("p-legacy".to_string()),
            turn_index: 0,
            kind: pt_bridge::EvidenceKind::Write,
            abs_path: "/tmp/repo/legacy.rs".to_string(),
            diff_preview: None,
            subagent_id: None,
        };
        let legacy = json!({
            "prompt_drafts": { "local:abc": { "text": "draft" } },
            "interview_drafts": {},
            "view_strips": {},
            "workbench_tabs": {},
            "preferences": { "theme_id": "default" },
            "session_evidence": {
                "local:abc": [legacy_entry]
            }
        });
        std::fs::write(
            dir.join("client-store.json"),
            serde_json::to_vec_pretty(&legacy).expect("serialize legacy"),
        )
        .expect("write legacy store");
        assert!(!dir.join("session-evidence.json").exists());

        // Load migrates legacy session_evidence into session-evidence.json.
        let mut store = ClientStore::load(&dir).expect("load legacy store");
        assert_eq!(store.session_evidence("local:abc"), vec![legacy_entry.clone()]);
        assert!(
            dir.join("session-evidence.json").is_file(),
            "legacy session_evidence should migrate to session-evidence.json on load"
        );

        // Subsequent client-store.json write omits session_evidence completely.
        store
            .put_entry(
                ClientStoreNamespace::PromptDrafts,
                "local:abc".to_string(),
                Some(json!({ "text": "updated" })),
            )
            .expect("put_entry");
        let raw_store: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.join("client-store.json")).expect("read client-store"),
        )
        .expect("parse client-store");
        assert!(
            raw_store.get("session_evidence").is_none(),
            "client-store.json must omit session_evidence when saved: {raw_store}"
        );

        // Reloading preserves both updated draft and migrated session evidence.
        let reloaded = ClientStore::load(&dir).expect("reload store");
        assert_eq!(reloaded.snapshot().prompt_drafts["local:abc"]["text"], "updated");
        assert_eq!(reloaded.session_evidence("local:abc"), vec![legacy_entry]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn async_client_store_preserves_fifo_order_and_stage_then_commit_on_failure() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-async-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let store = AsyncClientStore::load(dir.clone())
            .await
            .expect("load async store");

        // Enqueue multiple writes concurrently; FIFO ordering ensures the final value is "v3".
        let f1 = store.put_entry(
            ClientStoreNamespace::PromptDrafts,
            "k".to_string(),
            Some(json!("v1")),
        );
        let f2 = store.put_entry(
            ClientStoreNamespace::PromptDrafts,
            "k".to_string(),
            Some(json!("v2")),
        );
        let f3 = store.put_entry(
            ClientStoreNamespace::PromptDrafts,
            "k".to_string(),
            Some(json!("v3")),
        );
        let (r1, r2, r3) = tokio::join!(f1, f2, f3);
        r1.expect("v1");
        r2.expect("v2");
        r3.expect("v3");
        assert_eq!(store.snapshot().prompt_drafts.get("k"), Some(&json!("v3")));

        // Block client-store.json with a directory so the next write fails.
        let store_path = dir.join("client-store.json");
        std::fs::remove_file(&store_path).expect("remove store file");
        std::fs::create_dir(&store_path).expect("block store path");

        let err = store
            .save_preferences(PartialClientPreferences {
                theme_id: Some("should-not-commit".to_string()),
                ..PartialClientPreferences::default()
            })
            .await;
        assert!(err.is_err(), "blocked save_preferences must fail");
        assert_eq!(
            store.snapshot().preferences.theme_id,
            None,
            "failed async write must leave in-memory snapshot unchanged"
        );

        // Unblock and verify an evidence write succeeds independently in session-evidence.json.
        let entry = EvidenceEntry {
            call_id: Some("c1".to_string()),
            prompt_id: None,
            turn_index: 0,
            kind: pt_bridge::EvidenceKind::Read,
            abs_path: "/tmp/a.rs".to_string(),
            diff_preview: None,
            subagent_id: None,
        };
        store
            .set_session_evidence("local:s1".to_string(), vec![entry.clone()])
            .await
            .expect("evidence write succeeds even while client-store.json is blocked");
        assert_eq!(store.session_evidence("local:s1"), vec![entry]);

        std::fs::remove_dir(&store_path).expect("unblock store path");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    fn assert_mode_0600(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(path)
            .expect("stat quarantined file")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "expected 0600 permissions on {}, got {mode:o}", path.display());
    }

    fn list_corrupt_files(dir: &Path, stem: &str) -> Vec<PathBuf> {
        let prefix = format!("{stem}.corrupt-");
        std::fs::read_dir(dir)
            .expect("read state dir")
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with(&prefix) && n.ends_with(".json"))
            })
            .collect()
    }

    fn sample_evidence_entry(abs_path: &str) -> EvidenceEntry {
        EvidenceEntry {
            call_id: Some("call-1".to_string()),
            prompt_id: Some("prompt-1".to_string()),
            turn_index: 1,
            kind: pt_bridge::EvidenceKind::Edit,
            abs_path: abs_path.to_string(),
            diff_preview: None,
            subagent_id: None,
        }
    }

    #[test]
    fn malformed_client_store_is_quarantined_0600_while_other_partitions_load_intact() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-corrupt-client-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        // Write healthy session-evidence.json and sidebar-membership.json.
        let evidence_entry = sample_evidence_entry("/tmp/repo/keep.rs");
        let mut evidence_map = BTreeMap::new();
        evidence_map.insert("local:s1".to_string(), vec![evidence_entry.clone()]);
        std::fs::write(
            dir.join("session-evidence.json"),
            serde_json::to_vec_pretty(&evidence_map).expect("serialize evidence"),
        )
        .expect("write healthy session-evidence");

        let mut healthy_membership = SidebarMembershipStore::load(&dir).expect("init membership");
        healthy_membership
            .admit_working("local:s1")
            .expect("admit s1");

        // Write malformed client-store.json with looser permissions (0644) to verify quarantine tightens to 0600.
        let corrupt_bytes = b"{\"preferences\": { truncated";
        let client_path = dir.join("client-store.json");
        std::fs::write(&client_path, corrupt_bytes).expect("write corrupt client-store");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&client_path, std::fs::Permissions::from_mode(0o644))
                .expect("chmod 0644 corrupt client-store");
        }

        let store = ClientStore::load(&dir).expect("recover corrupt client store");
        assert_eq!(store.snapshot(), ClientStoreSnapshot::default());
        assert_eq!(store.session_evidence("local:s1"), vec![evidence_entry]);
        assert!(!client_path.exists(), "corrupt client-store.json should be moved to quarantine");

        assert_eq!(store.recovery_warnings().len(), 1);
        let warning = &store.recovery_warnings()[0];
        assert_eq!(warning.affected_data, "client_store");
        assert!(warning.message.contains("client-store.json"));
        assert!(warning.message.contains(&warning.quarantine_path));

        let quarantine_path = PathBuf::from(&warning.quarantine_path);
        assert!(quarantine_path.is_file(), "quarantine file must exist");
        assert_eq!(
            std::fs::read(&quarantine_path).expect("read quarantine file"),
            corrupt_bytes
        );
        #[cfg(unix)]
        assert_mode_0600(&quarantine_path);

        // Other two partitions were NOT quarantined and load intact.
        assert!(list_corrupt_files(&dir, "session-evidence").is_empty());
        assert!(list_corrupt_files(&dir, "sidebar-membership").is_empty());
        let membership = SidebarMembershipStore::load(&dir).expect("load healthy membership");
        assert!(membership.recovery_warnings().is_empty());
        assert!(membership.snapshot().working_set.contains("local:s1"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn malformed_session_evidence_and_sidebar_membership_recover_independently() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-corrupt-independent-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        // Seed healthy client-store.json and sidebar-membership.json.
        let mut initial_store = ClientStore::load(&dir).expect("init client store");
        initial_store
            .save_preferences(PartialClientPreferences {
                theme_id: Some("rose-pine".to_string()),
                ..PartialClientPreferences::default()
            })
            .expect("save theme");
        let mut initial_membership = SidebarMembershipStore::load(&dir).expect("init membership");
        initial_membership
            .admit_working("local:keep-me")
            .expect("admit session");

        // 1. Corrupt ONLY session-evidence.json.
        let corrupt_evidence = b"not valid json at all";
        std::fs::write(dir.join("session-evidence.json"), corrupt_evidence)
            .expect("write corrupt evidence");

        let recovered_store = ClientStore::load(&dir).expect("recover corrupt session evidence");
        assert_eq!(
            recovered_store.snapshot().preferences.theme_id.as_deref(),
            Some("rose-pine"),
            "healthy client-store.json must remain intact"
        );
        assert!(recovered_store.session_evidence("local:keep-me").is_empty());
        assert_eq!(recovered_store.recovery_warnings().len(), 1);
        let ev_warning = &recovered_store.recovery_warnings()[0];
        assert_eq!(ev_warning.affected_data, "session_evidence");
        let ev_quarantine = PathBuf::from(&ev_warning.quarantine_path);
        assert_eq!(
            std::fs::read(&ev_quarantine).expect("read quarantined evidence"),
            corrupt_evidence
        );
        #[cfg(unix)]
        assert_mode_0600(&ev_quarantine);

        let intact_membership = SidebarMembershipStore::load(&dir).expect("membership still intact");
        assert!(intact_membership.recovery_warnings().is_empty());
        assert!(intact_membership.snapshot().working_set.contains("local:keep-me"));

        // 2. Now restore healthy session-evidence.json and corrupt ONLY sidebar-membership.json.
        let mut store_for_evidence = recovered_store;
        let entry = sample_evidence_entry("/tmp/repo/evidence.rs");
        store_for_evidence
            .set_session_evidence("local:keep-me", vec![entry.clone()])
            .expect("persist healthy evidence");

        let corrupt_membership = b"[1, 2, 3]"; // wrong JSON shape for SidebarMembershipSnapshot
        std::fs::write(dir.join("sidebar-membership.json"), corrupt_membership)
            .expect("write corrupt membership");

        let recovered_membership =
            SidebarMembershipStore::load(&dir).expect("recover corrupt sidebar membership");
        assert!(recovered_membership.snapshot().working_order.is_empty());
        assert!(recovered_membership.snapshot().working_set.is_empty());
        assert!(recovered_membership.snapshot().archived.is_empty());
        assert!(!recovered_membership.is_dirty());
        assert_eq!(recovered_membership.recovery_warnings().len(), 1);
        let mem_warning = &recovered_membership.recovery_warnings()[0];
        assert_eq!(mem_warning.affected_data, "sidebar_membership");
        let mem_quarantine = PathBuf::from(&mem_warning.quarantine_path);
        assert_eq!(
            std::fs::read(&mem_quarantine).expect("read quarantined membership"),
            corrupt_membership
        );
        #[cfg(unix)]
        assert_mode_0600(&mem_quarantine);

        // ClientStore + session-evidence remain completely intact.
        let reloaded_store = ClientStore::load(&dir).expect("reload healthy client & evidence");
        assert!(reloaded_store.recovery_warnings().is_empty());
        assert_eq!(
            reloaded_store.snapshot().preferences.theme_id.as_deref(),
            Some("rose-pine")
        );
        assert_eq!(reloaded_store.session_evidence("local:keep-me"), vec![entry]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unsupported_schema_version_fails_without_quarantine_or_overwrite() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-future-schema-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        // client-store.json with future schema_version
        let future_client = serde_json::to_vec_pretty(&json!({
            "schema_version": 99,
            "preferences": { "theme_id": "future-theme" }
        }))
        .expect("serialize future client");
        let client_path = dir.join("client-store.json");
        std::fs::write(&client_path, &future_client).expect("write future client");
        let err = ClientStore::load(&dir)
            .err()
            .expect("future client-store schema_version must fail");
        assert!(err.to_string().contains("schema_version"));
        assert_eq!(std::fs::read(&client_path).expect("read client"), future_client);
        assert!(list_corrupt_files(&dir, "client-store").is_empty());
        std::fs::remove_file(&client_path).expect("cleanup client-store");

        // session-evidence.json with future schema_version
        let future_evidence = serde_json::to_vec_pretty(&json!({
            "schema_version": 42,
            "local:s1": []
        }))
        .expect("serialize future evidence");
        let evidence_path = dir.join("session-evidence.json");
        std::fs::write(&evidence_path, &future_evidence).expect("write future evidence");
        let err = ClientStore::load(&dir)
            .err()
            .expect("future session-evidence schema_version must fail");
        assert!(err.to_string().contains("schema_version"));
        assert_eq!(
            std::fs::read(&evidence_path).expect("read evidence"),
            future_evidence
        );
        assert!(list_corrupt_files(&dir, "session-evidence").is_empty());
        std::fs::remove_file(&evidence_path).expect("cleanup session-evidence");

        // sidebar-membership.json with future schema_version
        let future_membership = serde_json::to_vec_pretty(&json!({
            "schema_version": 7,
            "working_order": ["local:s1"]
        }))
        .expect("serialize future membership");
        let membership_path = dir.join("sidebar-membership.json");
        std::fs::write(&membership_path, &future_membership).expect("write future membership");
        let err = SidebarMembershipStore::load(&dir)
            .err()
            .expect("future sidebar-membership schema_version must fail");
        assert!(err.to_string().contains("schema_version"));
        assert_eq!(
            std::fs::read(&membership_path).expect("read membership"),
            future_membership
        );
        assert!(list_corrupt_files(&dir, "sidebar-membership").is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn permission_and_io_errors_do_not_quarantine_or_overwrite() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-io-perm-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        // I/O error: target path is a directory (IsADirectory).
        let client_dir = dir.join("client-store.json");
        std::fs::create_dir(&client_dir).expect("create blocking dir");
        assert!(ClientStore::load(&dir).is_err(), "IsADirectory must fail load");
        assert!(client_dir.is_dir(), "blocking directory must remain untouched");
        assert!(list_corrupt_files(&dir, "client-store").is_empty());
        std::fs::remove_dir(&client_dir).expect("remove blocking dir");

        // PermissionDenied on Unix when not running as root.
        #[cfg(unix)]
        if unsafe { libc::geteuid() } != 0 {
            use std::os::unix::fs::PermissionsExt;

            for (filename, stem, is_membership) in [
                ("client-store.json", "client-store", false),
                ("session-evidence.json", "session-evidence", false),
                ("sidebar-membership.json", "sidebar-membership", true),
            ] {
                let path = dir.join(filename);
                let original = b"{\"preserved\":true}";
                std::fs::write(&path, original).expect("write file");
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000))
                    .expect("chmod 0000");

                let res = if is_membership {
                    SidebarMembershipStore::load(&dir).map(|_| ())
                } else {
                    ClientStore::load(&dir).map(|_| ())
                };
                assert!(res.is_err(), "PermissionDenied on {filename} must fail load");
                assert!(
                    list_corrupt_files(&dir, stem).is_empty(),
                    "PermissionDenied on {filename} must NOT create quarantine file"
                );

                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
                    .expect("restore 0600");
                assert_eq!(
                    std::fs::read(&path).expect("read original"),
                    original,
                    "{filename} must remain untouched after PermissionDenied"
                );
                std::fs::remove_file(&path).expect("remove test file");
            }
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_quarantine_refuses_to_overwrite_original_file() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-failed-quarantine-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let corrupt_client = b"{corrupt client}";
        let corrupt_evidence = b"{corrupt evidence}";
        let corrupt_membership = b"{corrupt membership}";

        let client_path = dir.join("client-store.json");
        let evidence_path = dir.join("session-evidence.json");
        let membership_path = dir.join("sidebar-membership.json");

        std::fs::write(&client_path, corrupt_client).expect("write corrupt client");
        std::fs::write(&evidence_path, corrupt_evidence).expect("write corrupt evidence");
        std::fs::write(&membership_path, corrupt_membership).expect("write corrupt membership");

        // Deterministic quarantine failure via seam: must fail load and leave original files intact.
        let fail_quarantine = |_path: &Path, label: &str| -> Result<PathBuf> {
            Err(anyhow::anyhow!("simulated quarantine rename failure for {label}"))
        };
        assert!(ClientStore::load_with_quarantine(&dir, fail_quarantine).is_err());
        assert!(SidebarMembershipStore::load_with_quarantine(&dir, fail_quarantine).is_err());
        assert_eq!(std::fs::read(&client_path).expect("read client"), corrupt_client);
        assert_eq!(std::fs::read(&evidence_path).expect("read evidence"), corrupt_evidence);
        assert_eq!(
            std::fs::read(&membership_path).expect("read membership"),
            corrupt_membership
        );

        // Real filesystem quarantine failure on Unix (read-only state_dir 0500) when not root.
        #[cfg(unix)]
        if unsafe { libc::geteuid() } != 0 {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500))
                .expect("chmod 0500 state_dir");

            let client_res = ClientStore::load(&dir);
            let membership_res = SidebarMembershipStore::load(&dir);

            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
                .expect("restore 0700 state_dir");

            assert!(
                client_res.is_err(),
                "ClientStore::load must fail when quarantine rename is denied"
            );
            assert!(
                membership_res.is_err(),
                "SidebarMembershipStore::load must fail when quarantine rename is denied"
            );
            assert_eq!(std::fs::read(&client_path).expect("read client"), corrupt_client);
            assert_eq!(std::fs::read(&evidence_path).expect("read evidence"), corrupt_evidence);
            assert_eq!(
                std::fs::read(&membership_path).expect("read membership"),
                corrupt_membership
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}

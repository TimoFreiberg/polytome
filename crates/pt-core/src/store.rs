//! Durable client store and sidebar membership store persisted under the state directory.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use pt_bridge::{
    ClientStoreNamespace, ClientStoreSnapshot, EvidenceEntry, PartialClientPreferences,
    RecentProjectEntry, SshHostConfig,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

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
    std::fs::write(&temp_path, bytes)
        .with_context(|| format!("write temporary {label} {}", temp_path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(error) =
            std::fs::set_permissions(&temp_path, std::fs::Permissions::from_mode(0o600))
        {
            let _ = std::fs::remove_file(&temp_path);
            return Err(error)
                .with_context(|| format!("chmod {label} {}", temp_path.display()));
        }
    }
    if let Ok(file) = std::fs::File::open(&temp_path) {
        let _ = file.sync_all();
    }
    if let Err(error) = std::fs::rename(&temp_path, target_path) {
        let _ = std::fs::remove_file(&temp_path);
        return Err(error)
            .with_context(|| format!("replace {label} {}", target_path.display()));
    }
    Ok(())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ClientStoreFile {
    #[serde(flatten)]
    snapshot: ClientStoreSnapshot,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    session_evidence: BTreeMap<String, Vec<EvidenceEntry>>,
}

/// Loads and atomically persists `client-store.json` in the state directory.
pub struct ClientStore {
    path: PathBuf,
    file: ClientStoreFile,
}

impl ClientStore {
    /// Load the store from `state_dir`, falling back to defaults when absent.
    pub fn load(state_dir: &Path) -> Result<Self> {
        let path = state_dir.join("client-store.json");
        let file = match std::fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str(&raw)
                .with_context(|| format!("parse client store {}", path.display()))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                ClientStoreFile::default()
            }
            Err(error) => {
                return Err(error).with_context(|| format!("read client store {}", path.display()));
            }
        };
        Ok(Self { path, file })
    }

    pub fn snapshot(&self) -> ClientStoreSnapshot {
        self.file.snapshot.clone()
    }

    pub fn ssh_hosts(&self) -> Vec<SshHostConfig> {
        self.file.snapshot.preferences.ssh_hosts.clone()
    }

    pub fn session_evidence(&self, session_key: &str) -> Vec<EvidenceEntry> {
        self.file
            .session_evidence
            .get(session_key)
            .cloned()
            .unwrap_or_default()
    }

    pub fn set_session_evidence(
        &mut self,
        session_key: &str,
        entries: Vec<EvidenceEntry>,
    ) -> Result<()> {
        let mut next = self.file.clone();
        if entries.is_empty() {
            if next.session_evidence.remove(session_key).is_none() {
                return Ok(());
            }
        } else {
            if next.session_evidence.get(session_key) == Some(&entries) {
                return Ok(());
            }
            next.session_evidence
                .insert(session_key.to_string(), entries);
        }
        self.commit_file(next)
    }

    /// Insert or remove a namespaced entry, then persist the store.
    pub fn put_entry(
        &mut self,
        namespace: ClientStoreNamespace,
        key: String,
        value: Option<Value>,
    ) -> Result<()> {
        let mut next = self.file.clone();
        let map = match namespace {
            ClientStoreNamespace::PromptDrafts => &mut next.snapshot.prompt_drafts,
            ClientStoreNamespace::InterviewDrafts => &mut next.snapshot.interview_drafts,
            ClientStoreNamespace::ViewStrips => &mut next.snapshot.view_strips,
            ClientStoreNamespace::WorkbenchTabs => &mut next.snapshot.workbench_tabs,
        };
        match value {
            Some(value) => {
                map.insert(key, value);
            }
            None => {
                map.remove(&key);
            }
        }
        self.commit_file(next)
    }

    /// Merge partial preferences into the store, persisting to disk before updating memory.
    pub fn save_preferences(&mut self, partial: PartialClientPreferences) -> Result<()> {
        let mut next = self.file.clone();
        let preferences = &mut next.snapshot.preferences;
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
        self.commit_file(next)
    }

    pub fn record_recent_project(
        &mut self,
        host_id: &str,
        project_path: &str,
        project_name: &str,
        at_ms: i64,
    ) -> Result<()> {
        let mut next = self.file.clone();
        let recents = &mut next.snapshot.preferences.recent_projects;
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
        self.commit_file(next)
    }

    fn commit_file(&mut self, next: ClientStoreFile) -> Result<()> {
        let bytes =
            serde_json::to_vec_pretty(&next).context("serialize client store snapshot")?;
        atomic_write_0600(&self.path, "client store", &bytes)?;
        self.file = next;
        Ok(())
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
}

impl SidebarMembershipStore {
    pub fn load(state_dir: &Path) -> Result<Self> {
        let path = state_dir.join("sidebar-membership.json");
        let snapshot = match std::fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str(&raw)
                .with_context(|| format!("parse sidebar membership {}", path.display()))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                SidebarMembershipSnapshot::default()
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("read sidebar membership {}", path.display()));
            }
        };
        Ok(Self {
            path,
            snapshot,
            dirty: false,
        })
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
}

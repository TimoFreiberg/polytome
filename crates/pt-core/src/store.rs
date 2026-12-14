//! Durable client store persisted under the application state directory.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use pt_bridge::{
    ClientStoreNamespace, ClientStoreSnapshot, PartialClientPreferences, SshHostConfig,
};
use serde_json::Value;

/// Loads and atomically persists `client-store.json` in the state directory.
pub struct ClientStore {
    path: PathBuf,
    snapshot: ClientStoreSnapshot,
}

impl ClientStore {
    /// Load the store from `state_dir`, falling back to defaults when absent.
    pub fn load(state_dir: &Path) -> Result<Self> {
        let path = state_dir.join("client-store.json");
        let snapshot = match std::fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str(&raw)
                .with_context(|| format!("parse client store {}", path.display()))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                ClientStoreSnapshot::default()
            }
            Err(error) => {
                return Err(error).with_context(|| format!("read client store {}", path.display()));
            }
        };
        Ok(Self { path, snapshot })
    }

    pub fn snapshot(&self) -> ClientStoreSnapshot {
        self.snapshot.clone()
    }

    pub fn ssh_hosts(&self) -> Vec<SshHostConfig> {
        self.snapshot.preferences.ssh_hosts.clone()
    }

    /// Insert or remove a namespaced entry, then persist the store.
    pub fn put_entry(
        &mut self,
        namespace: ClientStoreNamespace,
        key: String,
        value: Option<Value>,
    ) -> Result<()> {
        let map = match namespace {
            ClientStoreNamespace::PromptDrafts => &mut self.snapshot.prompt_drafts,
            ClientStoreNamespace::InterviewDrafts => &mut self.snapshot.interview_drafts,
            ClientStoreNamespace::ViewStrips => &mut self.snapshot.view_strips,
        };
        match value {
            Some(value) => {
                map.insert(key, value);
            }
            None => {
                map.remove(&key);
            }
        }
        self.save()
    }

    /// Merge partial preferences into the store, then persist it.
    pub fn save_preferences(&mut self, partial: PartialClientPreferences) -> Result<()> {
        let preferences = &mut self.snapshot.preferences;
        if let Some(theme_id) = partial.theme_id {
            preferences.theme_id = Some(theme_id);
        }
        if let Some(keymap_overrides) = partial.keymap_overrides {
            preferences.keymap_overrides = keymap_overrides;
        }
        if let Some(ssh_hosts) = partial.ssh_hosts {
            preferences.ssh_hosts = ssh_hosts;
        }
        self.save()
    }

    fn save(&self) -> Result<()> {
        let parent = self
            .path
            .parent()
            .ok_or_else(|| anyhow::anyhow!("client store path has no parent directory"))?;
        std::fs::create_dir_all(parent)
            .with_context(|| format!("create state directory {}", parent.display()))?;
        let bytes =
            serde_json::to_vec_pretty(&self.snapshot).context("serialize client store snapshot")?;
        let temp_path = parent.join(format!(
            "client-store.json.tmp-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::write(&temp_path, &bytes)
            .with_context(|| format!("write temporary client store {}", temp_path.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Err(error) =
                std::fs::set_permissions(&temp_path, std::fs::Permissions::from_mode(0o600))
            {
                let _ = std::fs::remove_file(&temp_path);
                return Err(error)
                    .with_context(|| format!("chmod client store {}", temp_path.display()));
            }
        }
        if let Ok(file) = std::fs::File::open(&temp_path) {
            let _ = file.sync_all();
        }
        if let Err(error) = std::fs::rename(&temp_path, &self.path) {
            let _ = std::fs::remove_file(&temp_path);
            return Err(error)
                .with_context(|| format!("replace client store {}", self.path.display()));
        }
        Ok(())
    }
}

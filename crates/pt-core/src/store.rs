//! Durable client store and sidebar membership store persisted under the state directory.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};

use anyhow::{Context, Result};
use base64::Engine as _;
use pt_bridge::{
    ClientPreferences, ClientStoreNamespace, ClientStoreSnapshot, EvidenceEntry,
    PartialClientPreferences, RecentProjectEntry, SessionActivitySummary, SshHostConfig, StoreRecoveryWarning,
};
use pt_client::activity::SessionReadState;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, oneshot};

pub const CURRENT_STORE_SCHEMA_VERSION: u64 = 1;
const BLOB_SHA256_FIELD: &str = "blob_sha256";
const BLOB_ENCODING_FIELD: &str = "blob_encoding";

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
    if let Some(num) = version_val.as_number() {
        if num.as_u64() == Some(CURRENT_STORE_SCHEMA_VERSION) {
            return Ok(true);
        }
        return Err(anyhow::anyhow!(
            "unsupported {label} schema_version {num} in {} (supported: {CURRENT_STORE_SCHEMA_VERSION})",
            path.display()
        ));
    }
    Ok(false)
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

    // Enforce 0600 permissions BEFORE renaming into quarantine on a verified regular-file handle
    // so the original stays at its active path if chmod fails.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let file = std::fs::File::open(path).with_context(|| {
            format!("open corrupt {label} {} before quarantine", path.display())
        })?;
        let meta = file.metadata().with_context(|| {
            format!("stat corrupt {label} {} before quarantine", path.display())
        })?;
        if !meta.is_file() {
            anyhow::bail!(
                "refusing to quarantine non-regular {label} {}",
                path.display()
            );
        }
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .with_context(|| format!("chmod 0600 corrupt {label} {}", path.display()))?;
    }

    std::fs::rename(path, &quarantine_path).with_context(|| {
        format!(
            "quarantine corrupt {label} from {} to {} (refusing to overwrite original file)",
            path.display(),
            quarantine_path.display()
        )
    })?;

    Ok(quarantine_path)
}

/// Operator attention is keyed by session, independent of the current
/// daemon, subscription and history cursor. Mutations serialize under the
/// fleet lock so a stale writer cannot replace a newer acknowledgement.
pub(crate) struct ReadStore {
    path: PathBuf,
    records: BTreeMap<String, SessionReadState>,
    dirty: bool,
    last_save_error: Option<String>,
}

impl ReadStore {
    pub fn load(dir: &Path, warnings: &mut Vec<StoreRecoveryWarning>) -> Result<Self> {
        let path = dir.join("session-read-state.json");
        let records = match read_json_partition(&path, "session read state", false)? {
            PartitionReadOutcome::Loaded(records) => records,
            PartitionReadOutcome::Missing => BTreeMap::new(),
            PartitionReadOutcome::Malformed => {
                let quarantined = quarantine_corrupt_file(&path, "session read state")?;
                warnings.push(StoreRecoveryWarning {
                    affected_data: "session_read_state".into(),
                    message: "Session read state was corrupted. Unread badges have been reset.".into(),
                    quarantine_path: quarantined.to_string_lossy().into_owned(),
                });
                BTreeMap::new()
            }
        };
        Ok(Self {
            path,
            records,
            dirty: false,
            last_save_error: None,
        })
    }

    fn save(&mut self) -> Result<()> {
        let bytes = serde_json::to_vec(&self.records)?;
        match atomic_write_0600(&self.path, "session read state", &bytes) {
            Ok(()) => {
                self.dirty = false;
                self.last_save_error = None;
                Ok(())
            }
            Err(err) => {
                self.dirty = true;
                // Format against the stable target path and root cause so repeated identical
                // failures (even when temp-file creation fails with a random suffix) deduplicate.
                self.last_save_error = Some(format!(
                    "could not persist session read state to {}: {}",
                    self.path.display(),
                    err.root_cause()
                ));
                Err(err)
            }
        }
    }

    pub fn flush_if_dirty(&mut self) -> Result<()> {
        if !self.dirty {
            return Ok(());
        }
        self.save()
    }

    #[cfg(test)]
    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    pub fn last_save_error(&self) -> Option<&str> {
        self.last_save_error.as_deref()
    }

    pub fn project(&self, key: &str, activity: &mut SessionActivitySummary) {
        self.records
            .get(key)
            .unwrap_or(&SessionReadState::default())
            .project(activity);
    }

    pub fn observe(&mut self, key: &str, activity: &mut SessionActivitySummary) -> Result<()> {
        let changed = activity
            .last_outcome
            .as_ref()
            .is_some_and(|outcome| self.records.entry(key.to_owned()).or_default().observe(outcome));
        let res = if changed || self.dirty {
            self.save()
        } else {
            Ok(())
        };
        self.project(key, activity);
        res
    }

    pub fn set(&mut self, key: &str, unread: bool) -> Result<()> {
        let record = self.records.entry(key.to_owned()).or_default();
        let previous = record.clone();
        let was_dirty = self.dirty;
        record.set_unread(unread);
        if let Err(err) = self.save() {
            self.records.insert(key.to_owned(), previous);
            self.dirty = was_dirty;
            return Err(err);
        }
        Ok(())
    }
}

pub(crate) fn materialize_bundled_skills(state_dir: &Path) -> Result<PathBuf> {
    const EMBED: &[u8] = include_bytes!("../assets/skills/artifact-embed/SKILL.md");
    let dir = state_dir.join("bundled-skills");
    let path = dir.join("polytome:artifact-embed/SKILL.md");
    if std::fs::read(&path).ok().as_deref() != Some(EMBED) {
        atomic_write_0600(&path, "Polytome artifact-embed skill", EMBED)?;
    }
    let legacy_dir = dir.join("polytome-embed");
    if let Err(err) = std::fs::remove_dir_all(&legacy_dir) {
        if err.kind() != std::io::ErrorKind::NotFound {
            eprintln!(
                "pt-core: could not remove legacy bundled skill {}: {err}",
                legacy_dir.display()
            );
        }
    }
    Ok(dir)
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

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum DraftNamespace {
    Prompt,
    Interview,
    DirtyBuffer,
    Comment,
}

impl DraftNamespace {
    fn as_str(self) -> &'static str {
        match self {
            Self::Prompt => "prompt_drafts",
            Self::Interview => "interview_drafts",
            Self::DirtyBuffer => "dirty_buffers",
            Self::Comment => "comment_drafts",
        }
    }

    fn file_prefix(self) -> &'static str {
        match self {
            Self::Prompt => "prompt",
            Self::Interview => "interview",
            Self::DirtyBuffer => "buffer",
            Self::Comment => "comment",
        }
    }

    fn from_str(s: &str) -> Option<Self> {
        match s {
            "prompt_drafts" => Some(Self::Prompt),
            "interview_drafts" => Some(Self::Interview),
            "dirty_buffers" => Some(Self::DirtyBuffer),
            "comment_drafts" => Some(Self::Comment),
            _ => None,
        }
    }

    fn uses_attachment_blobs(self) -> bool {
        matches!(self, Self::Prompt | Self::Interview)
    }
}

fn validate_record_payload(ns: DraftNamespace, key: &str, value: &Value) -> Result<()> {
    match ns {
        DraftNamespace::DirtyBuffer => {
            let obj = value.as_object().ok_or_else(|| {
                anyhow::anyhow!("dirty buffer payload must be a JSON object")
            })?;
            let session_key = obj
                .get("sessionKey")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && !s.contains('\0'))
                .ok_or_else(|| {
                    anyhow::anyhow!("dirty buffer payload missing valid sessionKey")
                })?;
            let pane_id = obj
                .get("paneId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow::anyhow!("dirty buffer payload missing valid paneId"))?;
            let _rel_path = obj
                .get("relPath")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow::anyhow!("dirty buffer payload missing valid relPath"))?;
            if !obj.get("content").is_some_and(Value::is_string) {
                anyhow::bail!("dirty buffer payload missing string content");
            }
            if !obj.get("baseSha256").is_some_and(Value::is_string) {
                anyhow::bail!("dirty buffer payload missing string baseSha256");
            }
            if let Some(target_key) = obj.get("targetKey") {
                if !target_key.as_str().is_some_and(|s| !s.is_empty()) {
                    anyhow::bail!("dirty buffer payload has invalid targetKey");
                }
            }
            let expected_key = format!("{session_key}\0{pane_id}");
            if key != expected_key {
                anyhow::bail!(
                    "dirty buffer payload identity ({expected_key:?}) does not match record key ({key:?})"
                );
            }
            Ok(())
        }
        DraftNamespace::Comment => {
            if key.is_empty() {
                anyhow::bail!("comment draft key must not be empty");
            }
            let obj = value.as_object().ok_or_else(|| {
                anyhow::anyhow!("comment draft payload must be a JSON object")
            })?;
            if !obj
                .get("text")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
            {
                anyhow::bail!("comment draft payload missing non-empty string text");
            }
            Ok(())
        }
        DraftNamespace::Prompt | DraftNamespace::Interview => Ok(()),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DraftRecordFile {
    schema_version: u64,
    namespace: String,
    key: String,
    value: Value,
}

struct DraftLock(#[allow(dead_code)] std::fs::File);

fn acquire_draft_lock(lock_path: &Path) -> Result<DraftLock> {
    if let Some(parent) = lock_path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("create state directory {}", parent.display()))?;
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts
        .open(lock_path)
        .with_context(|| format!("open draft lock {}", lock_path.display()))?;
    file.lock()
        .with_context(|| format!("acquire exclusive draft lock {}", lock_path.display()))?;
    Ok(DraftLock(file))
}

fn collect_blob_digests_from_value(value: &Value, out: &mut BTreeSet<String>) {
    match value {
        Value::Object(map) => {
            if let Some(Value::String(digest)) = map.get(BLOB_SHA256_FIELD) {
                if is_valid_sha256_hex(digest) {
                    out.insert(digest.clone());
                }
            }
            for v in map.values() {
                collect_blob_digests_from_value(v, out);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_blob_digests_from_value(item, out);
            }
        }
        _ => {}
    }
}

enum RecordLoadOutcome {
    Loaded,
    Missing,
    Quarantined,
}

enum DiskBlobScan {
    UnsafeToGc,
    LiveDigests(BTreeSet<String>),
}

/// Per-record durable draft store backed by `drafts/<ns>-<sha256(key)>.json`
/// and content-addressed attachment blobs under `draft-attachments/<sha256>`.
struct DraftRecordStore {
    lock_path: PathBuf,
    drafts_dir: PathBuf,
    attachments_dir: PathBuf,
    prompt_drafts: BTreeMap<String, Value>,
    interview_drafts: BTreeMap<String, Value>,
    dirty_buffers: BTreeMap<String, Value>,
    comment_drafts: BTreeMap<String, Value>,
    record_digests: BTreeMap<(DraftNamespace, String), BTreeSet<String>>,
}

impl DraftRecordStore {
    fn load_with_quarantine<F>(
        state_dir: &Path,
        quarantine: &F,
        recovery_warnings: &mut Vec<StoreRecoveryWarning>,
    ) -> Result<Self>
    where
        F: Fn(&Path, &str) -> Result<PathBuf>,
    {
        let mut store = Self {
            lock_path: state_dir.join(".drafts.lock"),
            drafts_dir: state_dir.join("drafts"),
            attachments_dir: state_dir.join("draft-attachments"),
            prompt_drafts: BTreeMap::new(),
            interview_drafts: BTreeMap::new(),
            dirty_buffers: BTreeMap::new(),
            comment_drafts: BTreeMap::new(),
            record_digests: BTreeMap::new(),
        };

        let has_drafts_dir = store.drafts_dir.try_exists().with_context(|| {
            format!("stat drafts directory {}", store.drafts_dir.display())
        })?;
        let has_attachments_dir = store.attachments_dir.try_exists().with_context(|| {
            format!(
                "stat draft attachments directory {}",
                store.attachments_dir.display()
            )
        })?;
        if !has_drafts_dir && !has_attachments_dir {
            return Ok(store);
        }

        let lock = acquire_draft_lock(&store.lock_path)?;
        let had_quarantine = store.reload_records_locked(quarantine, recovery_warnings, &lock)?;
        if !had_quarantine {
            store.collect_orphaned_blobs(&lock);
        }

        Ok(store)
    }

    fn reload_records_locked<F>(
        &mut self,
        quarantine: &F,
        recovery_warnings: &mut Vec<StoreRecoveryWarning>,
        _lock: &DraftLock,
    ) -> Result<bool>
    where
        F: Fn(&Path, &str) -> Result<PathBuf>,
    {
        self.prompt_drafts.clear();
        self.interview_drafts.clear();
        self.dirty_buffers.clear();
        self.comment_drafts.clear();
        self.record_digests.clear();

        let mut paths = Vec::new();
        let mut had_quarantine = false;
        match std::fs::read_dir(&self.drafts_dir) {
            Ok(entries) => {
                for entry in entries {
                    let entry = entry.with_context(|| {
                        format!("read drafts directory entry in {}", self.drafts_dir.display())
                    })?;
                    let path = entry.path();
                    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                        continue;
                    };
                    if name.contains(".corrupt-") {
                        had_quarantine = true;
                        continue;
                    }
                    if !name.ends_with(".json") || name.contains(".tmp-") {
                        continue;
                    }
                    paths.push(path);
                }
                paths.sort();
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(err).with_context(|| {
                    format!("read drafts directory {}", self.drafts_dir.display())
                });
            }
        }

        for path in paths {
            if matches!(
                self.load_record_file(&path, None, quarantine, recovery_warnings)?,
                RecordLoadOutcome::Quarantined
            ) {
                had_quarantine = true;
            }
        }

        Ok(had_quarantine)
    }

    fn load_record_file<F>(
        &mut self,
        path: &Path,
        expected: Option<(DraftNamespace, &str)>,
        quarantine: &F,
        recovery_warnings: &mut Vec<StoreRecoveryWarning>,
    ) -> Result<RecordLoadOutcome>
    where
        F: Fn(&Path, &str) -> Result<PathBuf>,
    {
        let outcome = read_json_partition::<DraftRecordFile>(path, "draft record", false)?;
        match outcome {
            PartitionReadOutcome::Missing => Ok(RecordLoadOutcome::Missing),
            PartitionReadOutcome::Malformed => {
                Self::quarantine_record(path, quarantine, recovery_warnings)?;
                Ok(RecordLoadOutcome::Quarantined)
            }
            PartitionReadOutcome::Loaded(record) => {
                let Some(ns) = DraftNamespace::from_str(&record.namespace) else {
                    Self::quarantine_record(path, quarantine, recovery_warnings)?;
                    return Ok(RecordLoadOutcome::Quarantined);
                };
                if record.key.is_empty()
                    || path != self.record_path(ns, &record.key)
                    || expected.is_some_and(|(expected_ns, expected_key)| {
                        ns != expected_ns || record.key != expected_key
                    })
                {
                    Self::quarantine_record(path, quarantine, recovery_warnings)?;
                    return Ok(RecordLoadOutcome::Quarantined);
                }
                let mut digests = BTreeSet::new();
                let hydrated = if ns.uses_attachment_blobs() {
                    match self.hydrate_attachments(&record.value, &mut digests)? {
                        Some(hydrated) => hydrated,
                        None => {
                            Self::quarantine_record(path, quarantine, recovery_warnings)?;
                            return Ok(RecordLoadOutcome::Quarantined);
                        }
                    }
                } else {
                    record.value
                };
                if validate_record_payload(ns, &record.key, &hydrated).is_err() {
                    Self::quarantine_record(path, quarantine, recovery_warnings)?;
                    return Ok(RecordLoadOutcome::Quarantined);
                }
                match ns {
                    DraftNamespace::Prompt => {
                        self.prompt_drafts.insert(record.key.clone(), hydrated);
                    }
                    DraftNamespace::Interview => {
                        self.interview_drafts.insert(record.key.clone(), hydrated);
                    }
                    DraftNamespace::DirtyBuffer => {
                        self.dirty_buffers.insert(record.key.clone(), hydrated);
                    }
                    DraftNamespace::Comment => {
                        self.comment_drafts.insert(record.key.clone(), hydrated);
                    }
                }
                if digests.is_empty() {
                    self.record_digests.remove(&(ns, record.key));
                } else {
                    self.record_digests.insert((ns, record.key), digests);
                }
                Ok(RecordLoadOutcome::Loaded)
            }
        }
    }

    fn quarantine_record<F>(
        path: &Path,
        quarantine: &F,
        recovery_warnings: &mut Vec<StoreRecoveryWarning>,
    ) -> Result<()>
    where
        F: Fn(&Path, &str) -> Result<PathBuf>,
    {
        let quarantine_path = quarantine(path, "draft record")?;
        let quarantine_str = quarantine_path.to_string_lossy().into_owned();
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("draft.json");
        let (affected_data, message) = if file_name.starts_with("buffer-") {
            (
                "dirty_buffer".to_string(),
                format!(
                    "A saved dirty buffer recovery snapshot ({file_name}) was corrupted and quarantined at {quarantine_str}."
                ),
            )
        } else {
            (
                "draft_record".to_string(),
                format!(
                    "A saved draft record ({file_name}) was corrupted and quarantined at {quarantine_str}."
                ),
            )
        };
        recovery_warnings.push(StoreRecoveryWarning {
            affected_data,
            message,
            quarantine_path: quarantine_str,
        });
        Ok(())
    }

    fn record_path(&self, ns: DraftNamespace, key: &str) -> PathBuf {
        self.drafts_dir
            .join(format!("{}-{}.json", ns.file_prefix(), sha256_hex(key.as_bytes())))
    }

    #[cfg(test)]
    fn migrate_legacy_drafts<F>(
        &mut self,
        prompt_drafts: BTreeMap<String, Value>,
        interview_drafts: BTreeMap<String, Value>,
        quarantine: &F,
        recovery_warnings: &mut Vec<StoreRecoveryWarning>,
    ) -> Result<()>
    where
        F: Fn(&Path, &str) -> Result<PathBuf>,
    {
        if prompt_drafts.is_empty() && interview_drafts.is_empty() {
            return Ok(());
        }
        let lock = acquire_draft_lock(&self.lock_path)?;
        self.migrate_legacy_drafts_locked(
            prompt_drafts,
            interview_drafts,
            quarantine,
            recovery_warnings,
            &lock,
        )
    }

    fn migrate_legacy_drafts_locked<F>(
        &mut self,
        prompt_drafts: BTreeMap<String, Value>,
        interview_drafts: BTreeMap<String, Value>,
        quarantine: &F,
        recovery_warnings: &mut Vec<StoreRecoveryWarning>,
        lock: &DraftLock,
    ) -> Result<()>
    where
        F: Fn(&Path, &str) -> Result<PathBuf>,
    {
        for (ns, entries) in [
            (DraftNamespace::Prompt, prompt_drafts),
            (DraftNamespace::Interview, interview_drafts),
        ] {
            for (key, value) in entries {
                let path = self.record_path(ns, &key);
                match self.load_record_file(
                    &path,
                    Some((ns, key.as_str())),
                    quarantine,
                    recovery_warnings,
                )? {
                    RecordLoadOutcome::Loaded => {}
                    RecordLoadOutcome::Missing | RecordLoadOutcome::Quarantined => {
                        self.put_locked(ns, key, Some(value), lock)?;
                    }
                }
            }
        }
        Ok(())
    }

    fn put(&mut self, ns: DraftNamespace, key: String, value: Option<Value>) -> Result<()> {
        let lock = acquire_draft_lock(&self.lock_path)?;
        self.put_locked(ns, key, value, &lock)
    }

    fn put_locked(
        &mut self,
        ns: DraftNamespace,
        key: String,
        value: Option<Value>,
        lock: &DraftLock,
    ) -> Result<()> {
        let path = self.record_path(ns, &key);
        let old_digests = self
            .record_digests
            .get(&(ns, key.clone()))
            .cloned()
            .unwrap_or_default();

        match value {
            Some(hydrated_val) => {
                validate_record_payload(ns, &key, &hydrated_val)?;
                let mut new_digests = BTreeSet::new();
                let mut created_blobs = BTreeSet::new();
                let externalized = if ns.uses_attachment_blobs() {
                    match self.externalize_attachments(
                        &hydrated_val,
                        &mut new_digests,
                        &mut created_blobs,
                    ) {
                        Ok(v) => v,
                        Err(err) => {
                            self.rollback_created_blobs(lock, &created_blobs);
                            return Err(err);
                        }
                    }
                } else {
                    hydrated_val.clone()
                };
                let record = DraftRecordFile {
                    schema_version: CURRENT_STORE_SCHEMA_VERSION,
                    namespace: ns.as_str().to_string(),
                    key: key.clone(),
                    value: externalized,
                };
                let write_res: Result<()> = (|| {
                    let bytes = serde_json::to_vec_pretty(&record)
                        .context("serialize draft record")?;
                    atomic_write_0600(&path, "draft record", &bytes)?;
                    Ok(())
                })();
                if let Err(err) = write_res {
                    self.rollback_created_blobs(lock, &created_blobs);
                    return Err(err);
                }

                match ns {
                    DraftNamespace::Prompt => {
                        self.prompt_drafts.insert(key.clone(), hydrated_val);
                    }
                    DraftNamespace::Interview => {
                        self.interview_drafts.insert(key.clone(), hydrated_val);
                    }
                    DraftNamespace::DirtyBuffer => {
                        self.dirty_buffers.insert(key.clone(), hydrated_val);
                    }
                    DraftNamespace::Comment => {
                        self.comment_drafts.insert(key.clone(), hydrated_val);
                    }
                }
                if new_digests.is_empty() {
                    self.record_digests.remove(&(ns, key));
                } else {
                    self.record_digests.insert((ns, key), new_digests.clone());
                }
                self.prune_unreferenced_blobs(lock, &old_digests, &new_digests);
            }
            None => {
                match std::fs::remove_file(&path) {
                    Ok(()) => {}
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                    Err(err) => {
                        return Err(err)
                            .with_context(|| format!("remove draft record {}", path.display()));
                    }
                }
                match ns {
                    DraftNamespace::Prompt => {
                        self.prompt_drafts.remove(&key);
                    }
                    DraftNamespace::Interview => {
                        self.interview_drafts.remove(&key);
                    }
                    DraftNamespace::DirtyBuffer => {
                        self.dirty_buffers.remove(&key);
                    }
                    DraftNamespace::Comment => {
                        self.comment_drafts.remove(&key);
                    }
                }
                self.record_digests.remove(&(ns, key));
                self.prune_unreferenced_blobs(lock, &old_digests, &BTreeSet::new());
            }
        }
        Ok(())
    }

    /// Scans the actual on-disk `drafts/` directory while holding the exclusive
    /// draft lock to collect all live `blob_sha256` references.
    /// Returns `DiskBlobScan::UnsafeToGc` if any `.corrupt-` quarantined file or
    /// unreadable/malformed draft record is present so destructive blob GC never
    /// strips blobs needed for manual recovery or written by another process.
    fn scan_disk_blob_references(&self, _lock: &DraftLock) -> DiskBlobScan {
        let entries = match std::fs::read_dir(&self.drafts_dir) {
            Ok(entries) => entries,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return DiskBlobScan::LiveDigests(BTreeSet::new());
            }
            Err(_) => return DiskBlobScan::UnsafeToGc,
        };

        let mut digests = BTreeSet::new();
        for entry in entries {
            let Ok(entry) = entry else {
                return DiskBlobScan::UnsafeToGc;
            };
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.contains(".corrupt-") {
                return DiskBlobScan::UnsafeToGc;
            }
            if !name.ends_with(".json") || name.contains(".tmp-") {
                continue;
            }
            let Ok(file_type) = entry.file_type() else {
                return DiskBlobScan::UnsafeToGc;
            };
            if !file_type.is_file() {
                continue;
            }
            let Ok(bytes) = std::fs::read(&path) else {
                return DiskBlobScan::UnsafeToGc;
            };
            let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
                return DiskBlobScan::UnsafeToGc;
            };
            collect_blob_digests_from_value(&value, &mut digests);
        }

        DiskBlobScan::LiveDigests(digests)
    }

    fn prune_unreferenced_blobs(
        &self,
        lock: &DraftLock,
        old_digests: &BTreeSet<String>,
        new_digests: &BTreeSet<String>,
    ) {
        let candidates: Vec<&String> = old_digests
            .iter()
            .filter(|digest| !new_digests.contains(*digest))
            .collect();
        if candidates.is_empty() {
            return;
        }
        let DiskBlobScan::LiveDigests(disk_referenced) = self.scan_disk_blob_references(lock) else {
            return;
        };
        for digest in candidates {
            let still_used = disk_referenced.contains(digest)
                || self
                    .record_digests
                    .values()
                    .any(|set| set.contains(digest));
            if !still_used {
                let _ = std::fs::remove_file(self.attachments_dir.join(digest));
            }
        }
    }

    fn rollback_created_blobs(&self, lock: &DraftLock, created_blobs: &BTreeSet<String>) {
        if created_blobs.is_empty() {
            return;
        }
        let DiskBlobScan::LiveDigests(disk_referenced) = self.scan_disk_blob_references(lock) else {
            return;
        };
        for digest in created_blobs {
            let still_used = disk_referenced.contains(digest)
                || self
                    .record_digests
                    .values()
                    .any(|set| set.contains(digest));
            if !still_used {
                let _ = std::fs::remove_file(self.attachments_dir.join(digest));
            }
        }
    }

    fn collect_orphaned_blobs(&self, lock: &DraftLock) {
        let DiskBlobScan::LiveDigests(disk_referenced) = self.scan_disk_blob_references(lock) else {
            return;
        };
        let Ok(entries) = std::fs::read_dir(&self.attachments_dir) else {
            return;
        };
        let mut referenced: BTreeSet<&str> = disk_referenced.iter().map(String::as_str).collect();
        referenced.extend(
            self.record_digests
                .values()
                .flat_map(|set| set.iter().map(String::as_str)),
        );
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !is_valid_sha256_hex(name) {
                continue;
            }
            if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
                continue;
            }
            if !referenced.contains(name) {
                let _ = std::fs::remove_file(&path);
            }
        }
    }

    fn externalize_attachments(
        &self,
        value: &Value,
        digests: &mut BTreeSet<String>,
        created_blobs: &mut BTreeSet<String>,
    ) -> Result<Value> {
        match value {
            Value::Object(map) => {
                if let (Some(Value::String(_media_type)), Some(Value::String(b64))) =
                    (map.get("media_type"), map.get("data_base64"))
                {
                    if !map.contains_key(BLOB_SHA256_FIELD) {
                        let (bytes, raw_encoding) = match base64::engine::general_purpose::STANDARD
                            .decode(b64)
                        {
                            Ok(decoded)
                                if base64::engine::general_purpose::STANDARD.encode(&decoded)
                                    == *b64 =>
                            {
                                (decoded, false)
                            }
                            _ => (b64.as_bytes().to_vec(), true),
                        };
                        let digest = sha256_hex(&bytes);
                        let blob_path = self.attachments_dir.join(&digest);
                        let write_action = match std::fs::read(&blob_path) {
                            Ok(existing) => {
                                if existing == bytes {
                                    None
                                } else {
                                    Some(false)
                                }
                            }
                            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some(true),
                            Err(err) => {
                                return Err(err).with_context(|| {
                                    format!("read draft attachment {}", blob_path.display())
                                });
                            }
                        };
                        if let Some(is_new) = write_action {
                            atomic_write_0600(&blob_path, "draft attachment", &bytes)?;
                            if is_new {
                                created_blobs.insert(digest.clone());
                            }
                        }
                        digests.insert(digest.clone());
                        let mut next = serde_json::Map::with_capacity(map.len() + 1);
                        for (k, v) in map {
                            if k == "data_base64" {
                                continue;
                            }
                            next.insert(
                                k.clone(),
                                self.externalize_attachments(v, digests, created_blobs)?,
                            );
                        }
                        next.insert(BLOB_SHA256_FIELD.to_string(), Value::String(digest));
                        if raw_encoding {
                            next.insert(
                                BLOB_ENCODING_FIELD.to_string(),
                                Value::String("raw".to_string()),
                            );
                        }
                        return Ok(Value::Object(next));
                    }
                }
                let mut next = serde_json::Map::with_capacity(map.len());
                for (k, v) in map {
                    next.insert(
                        k.clone(),
                        self.externalize_attachments(v, digests, created_blobs)?,
                    );
                }
                Ok(Value::Object(next))
            }
            Value::Array(items) => {
                let mut next = Vec::with_capacity(items.len());
                for item in items {
                    next.push(self.externalize_attachments(item, digests, created_blobs)?);
                }
                Ok(Value::Array(next))
            }
            other => Ok(other.clone()),
        }
    }

    fn hydrate_attachments(
        &self,
        value: &Value,
        digests: &mut BTreeSet<String>,
    ) -> Result<Option<Value>> {
        match value {
            Value::Object(map) => {
                if let Some(Value::String(digest)) = map.get(BLOB_SHA256_FIELD) {
                    if !is_valid_sha256_hex(digest) {
                        return Ok(None);
                    }
                    let blob_path = self.attachments_dir.join(digest);
                    let bytes = match std::fs::read(&blob_path) {
                        Ok(bytes) => bytes,
                        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                            return Ok(None);
                        }
                        Err(err) => {
                            return Err(err).with_context(|| {
                                format!("read draft attachment {}", blob_path.display())
                            });
                        }
                    };
                    if sha256_hex(&bytes) != *digest {
                        return Ok(None);
                    }
                    let encoding = map
                        .get(BLOB_ENCODING_FIELD)
                        .and_then(Value::as_str)
                        .unwrap_or("base64");
                    let data_base64 = match encoding {
                        "raw" => match String::from_utf8(bytes) {
                            Ok(s) => s,
                            Err(_) => return Ok(None),
                        },
                        "base64" => base64::engine::general_purpose::STANDARD.encode(&bytes),
                        _ => return Ok(None),
                    };
                    digests.insert(digest.clone());
                    let mut next = serde_json::Map::with_capacity(map.len());
                    for (k, v) in map {
                        if k == BLOB_SHA256_FIELD || k == BLOB_ENCODING_FIELD {
                            continue;
                        }
                        let Some(hv) = self.hydrate_attachments(v, digests)? else {
                            return Ok(None);
                        };
                        next.insert(k.clone(), hv);
                    }
                    next.insert("data_base64".to_string(), Value::String(data_base64));
                    return Ok(Some(Value::Object(next)));
                }
                let mut next = serde_json::Map::with_capacity(map.len());
                for (k, v) in map {
                    let Some(hv) = self.hydrate_attachments(v, digests)? else {
                        return Ok(None);
                    };
                    next.insert(k.clone(), hv);
                }
                Ok(Some(Value::Object(next)))
            }
            Value::Array(items) => {
                let mut next = Vec::with_capacity(items.len());
                for item in items {
                    let Some(hv) = self.hydrate_attachments(item, digests)? else {
                        return Ok(None);
                    };
                    next.push(hv);
                }
                Ok(Some(Value::Array(next)))
            }
            other => Ok(Some(other.clone())),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize)]
struct PersistedClientStoreFile {
    schema_version: u64,
    view_strips: BTreeMap<String, Value>,
    workbench_tabs: BTreeMap<String, Value>,
    preferences: ClientPreferences,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct LegacyClientStoreFile {
    #[serde(flatten)]
    snapshot: ClientStoreSnapshot,
    #[serde(default)]
    session_evidence: BTreeMap<String, Vec<EvidenceEntry>>,
}

/// Loads and atomically persists `client-store.json`, `session-evidence.json`,
/// and per-record drafts under `drafts/` + `draft-attachments/` in the state directory.
pub struct ClientStore {
    path: PathBuf,
    evidence_path: PathBuf,
    view_strips: BTreeMap<String, Value>,
    workbench_tabs: BTreeMap<String, Value>,
    preferences: ClientPreferences,
    drafts: DraftRecordStore,
    session_evidence: BTreeMap<String, Vec<EvidenceEntry>>,
    recovery_warnings: Vec<StoreRecoveryWarning>,
}

impl ClientStore {
    /// Load the store from `state_dir`, falling back to defaults when absent.
    ///
    /// Malformed JSON partitions and individual draft records are quarantined
    /// independently with `0600` permissions and reset to clean defaults with
    /// structured [`StoreRecoveryWarning`] entries.
    /// Permission, I/O, and unsupported `schema_version` errors fail load without
    /// quarantining or overwriting the file.
    ///
    /// Transparently migrates any legacy `session_evidence`, `prompt_drafts`, and
    /// `interview_drafts` embedded in `client-store.json` into their dedicated
    /// partitions on load.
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
                        "Client preferences (client-store.json) were corrupted and reset to defaults. The unreadable file was quarantined at {quarantine_str}."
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
                // Persist an empty session-evidence.json partition so missing-partition
                // migration on next startup cannot resurrect stale embedded legacy evidence.
                atomic_write_0600(&evidence_path, "session evidence", b"{}")?;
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

        let mut view_strips = legacy.snapshot.view_strips;
        let mut workbench_tabs = legacy.snapshot.workbench_tabs;
        let mut preferences = legacy.snapshot.preferences;

        let mut drafts =
            DraftRecordStore::load_with_quarantine(state_dir, &quarantine, &mut recovery_warnings)?;

        let had_legacy_drafts = !legacy.snapshot.prompt_drafts.is_empty()
            || !legacy.snapshot.interview_drafts.is_empty();
        if had_legacy_drafts {
            let lock = acquire_draft_lock(&drafts.lock_path)?;
            match read_json_partition::<LegacyClientStoreFile>(&path, "client store", false)? {
                PartitionReadOutcome::Loaded(current) => {
                    view_strips = current.snapshot.view_strips;
                    workbench_tabs = current.snapshot.workbench_tabs;
                    preferences = current.snapshot.preferences;
                    let still_has_legacy_drafts = !current.snapshot.prompt_drafts.is_empty()
                        || !current.snapshot.interview_drafts.is_empty();
                    if still_has_legacy_drafts {
                        drafts.migrate_legacy_drafts_locked(
                            current.snapshot.prompt_drafts,
                            current.snapshot.interview_drafts,
                            &quarantine,
                            &mut recovery_warnings,
                            &lock,
                        )?;
                        Self::write_client_store_file_at(
                            &path,
                            &view_strips,
                            &workbench_tabs,
                            &preferences,
                        )?;
                    } else {
                        drafts.reload_records_locked(&quarantine, &mut recovery_warnings, &lock)?;
                    }
                }
                PartitionReadOutcome::Missing | PartitionReadOutcome::Malformed => {}
            }
            drop(lock);
        }

        let store = Self {
            path,
            evidence_path,
            view_strips,
            workbench_tabs,
            preferences,
            drafts,
            session_evidence,
            recovery_warnings,
        };

        Ok(store)
    }

    pub fn recovery_warnings(&self) -> &[StoreRecoveryWarning] {
        &self.recovery_warnings
    }

    pub fn snapshot(&self) -> ClientStoreSnapshot {
        ClientStoreSnapshot {
            prompt_drafts: self.drafts.prompt_drafts.clone(),
            interview_drafts: self.drafts.interview_drafts.clone(),
            dirty_buffers: self.drafts.dirty_buffers.clone(),
            comment_drafts: self.drafts.comment_drafts.clone(),
            view_strips: self.view_strips.clone(),
            workbench_tabs: self.workbench_tabs.clone(),
            preferences: self.preferences.clone(),
        }
    }

    pub fn dirty_buffers(&self) -> &BTreeMap<String, Value> {
        &self.drafts.dirty_buffers
    }

    pub fn get_dirty_buffer(&self, key: &str) -> Option<&Value> {
        self.drafts.dirty_buffers.get(key)
    }

    pub fn ssh_hosts(&self) -> Vec<SshHostConfig> {
        self.preferences.ssh_hosts.clone()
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

    /// Insert or remove a namespaced entry.
    /// Draft namespaces write exclusively to per-record files under `drafts/` (never touching
    /// `client-store.json`); layout namespaces persist to `client-store.json`.
    pub fn put_entry(
        &mut self,
        namespace: ClientStoreNamespace,
        key: String,
        value: Option<Value>,
    ) -> Result<()> {
        match namespace {
            ClientStoreNamespace::PromptDrafts => {
                self.drafts.put(DraftNamespace::Prompt, key, value)
            }
            ClientStoreNamespace::InterviewDrafts => {
                self.drafts.put(DraftNamespace::Interview, key, value)
            }
            ClientStoreNamespace::DirtyBuffers => {
                self.drafts.put(DraftNamespace::DirtyBuffer, key, value)
            }
            ClientStoreNamespace::CommentDrafts => {
                self.drafts.put(DraftNamespace::Comment, key, value)
            }
            ClientStoreNamespace::ViewStrips => {
                let mut next = self.view_strips.clone();
                match value {
                    Some(v) => {
                        next.insert(key, v);
                    }
                    None => {
                        next.remove(&key);
                    }
                }
                self.write_client_store_file(&next, &self.workbench_tabs, &self.preferences)?;
                self.view_strips = next;
                Ok(())
            }
            ClientStoreNamespace::WorkbenchTabs => {
                let mut next = self.workbench_tabs.clone();
                match value {
                    Some(v) => {
                        next.insert(key, v);
                    }
                    None => {
                        next.remove(&key);
                    }
                }
                self.write_client_store_file(&self.view_strips, &next, &self.preferences)?;
                self.workbench_tabs = next;
                Ok(())
            }
        }
    }

    /// Merge partial preferences into the store, persisting to disk before updating memory.
    pub fn save_preferences(&mut self, partial: PartialClientPreferences) -> Result<()> {
        let mut preferences = self.preferences.clone();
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
        for (incoming, target) in [
            (partial.pinned_projects, &mut preferences.pinned_projects),
            (
                partial.pinned_session_order,
                &mut preferences.pinned_session_order,
            ),
        ] {
            let Some(ids) = incoming else { continue };
            let mut cleaned = Vec::new();
            for id in ids {
                let trimmed = id.trim();
                if !trimmed.is_empty() && !cleaned.iter().any(|existing| existing == trimmed) {
                    cleaned.push(trimmed.to_string());
                }
            }
            *target = cleaned;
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
        if let Some(enabled) = partial.bundle_polytome_skills {
            preferences.bundle_polytome_skills = Some(enabled);
        }
        if let Some(prevent_sleep) = partial.prevent_sleep_while_running {
            preferences.prevent_sleep_while_running = Some(prevent_sleep);
        }
        self.write_client_store_file(&self.view_strips, &self.workbench_tabs, &preferences)?;
        self.preferences = preferences;
        Ok(())
    }

    pub fn record_recent_project(
        &mut self,
        host_id: &str,
        project_path: &str,
        project_name: &str,
        at_ms: i64,
    ) -> Result<()> {
        let mut preferences = self.preferences.clone();
        let recents = &mut preferences.recent_projects;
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
        self.write_client_store_file(&self.view_strips, &self.workbench_tabs, &preferences)?;
        self.preferences = preferences;
        Ok(())
    }

    fn write_client_store_file_at(
        path: &Path,
        view_strips: &BTreeMap<String, Value>,
        workbench_tabs: &BTreeMap<String, Value>,
        preferences: &ClientPreferences,
    ) -> Result<()> {
        let persisted = PersistedClientStoreFile {
            schema_version: CURRENT_STORE_SCHEMA_VERSION,
            view_strips: view_strips.clone(),
            workbench_tabs: workbench_tabs.clone(),
            preferences: preferences.clone(),
        };
        let bytes =
            serde_json::to_vec_pretty(&persisted).context("serialize client store snapshot")?;
        atomic_write_0600(path, "client store", &bytes)
    }

    fn write_client_store_file(
        &self,
        view_strips: &BTreeMap<String, Value>,
        workbench_tabs: &BTreeMap<String, Value>,
        preferences: &ClientPreferences,
    ) -> Result<()> {
        Self::write_client_store_file_at(&self.path, view_strips, workbench_tabs, preferences)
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
            snapshot: store.snapshot(),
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
    fn client_store_persists_pin_orders_and_loads_legacy_without_fields() {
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
        assert!(store.snapshot().preferences.pinned_session_order.is_empty());

        store
            .save_preferences(PartialClientPreferences {
                pinned_session_order: Some(vec![" b ".into(), "".into(), "a".into(), "b".into()]),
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
            reloaded.snapshot().preferences.pinned_session_order,
            ["b", "a"]
        );
        assert_eq!(
            reloaded.snapshot().preferences.pinned_projects,
            vec!["local:/tmp/beta", "local:/tmp/alpha"]
        );

        let mut store2 = reloaded;
        store2
            .save_preferences(PartialClientPreferences {
                pinned_session_order: Some(vec![]),
                pinned_projects: Some(vec![]),
                ..PartialClientPreferences::default()
            })
            .expect("clear pinned_projects");
        let cleared = ClientStore::load(&dir).expect("reload cleared store");
        assert!(cleared.snapshot().preferences.pinned_projects.is_empty());
        assert!(cleared
            .snapshot()
            .preferences
            .pinned_session_order
            .is_empty());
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
        assert_eq!(prefs.bundle_polytome_skills, None);

        store
            .save_preferences(PartialClientPreferences {
                notifications_turn_mode: Some("always".to_string()),
                notifications_permissions_enabled: Some(false),
                notifications_questions_enabled: Some(true),
                notifications_sound: Some("Glass".to_string()),
                prevent_sleep_while_running: Some(true),
                bundle_polytome_skills: Some(false),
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
        assert_eq!(prefs2.bundle_polytome_skills, Some(false));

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

        // Remove the blocking directory and perform an unrelated client-store write;
        // the failed preference mutation must NOT leak onto disk.
        std::fs::remove_dir(&store_path).expect("remove blocking directory");
        store
            .put_entry(
                ClientStoreNamespace::ViewStrips,
                "strip-1".to_string(),
                Some(serde_json::json!({ "ids": ["chat"] })),
            )
            .expect("unrelated client-store write succeeds");

        let reloaded = ClientStore::load(&dir).expect("reload store after unrelated write");
        assert_eq!(
            reloaded.snapshot().preferences.theme_id.as_deref(),
            Some("rose-pine")
        );
        assert_eq!(reloaded.snapshot().preferences.font_size_px, Some(15));
        assert_eq!(
            reloaded.snapshot().view_strips.get("strip-1"),
            Some(&serde_json::json!({ "ids": ["chat"] }))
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

        // Block client-store.json with a directory so the next preference write fails.
        let store_path = dir.join("client-store.json");
        if store_path.exists() {
            std::fs::remove_file(&store_path).expect("remove store file");
        }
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

    #[test]
    fn per_record_draft_writes_and_deletes_are_isolated_from_client_store() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-per-record-drafts-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let mut store = ClientStore::load(&dir).expect("load fresh store");
        store
            .put_entry(
                ClientStoreNamespace::PromptDrafts,
                "local:s1".to_string(),
                Some(json!({ "parts": ["draft one"], "images": [] })),
            )
            .expect("write prompt draft");
        store
            .put_entry(
                ClientStoreNamespace::InterviewDrafts,
                "[\"local:s1\",\"req-1\"]".to_string(),
                Some(json!({ "fingerprint": "fp1", "index": 0, "answers": [], "feedback": "hi" })),
            )
            .expect("write interview draft");

        // Writing drafts must not create or touch client-store.json.
        assert!(
            !dir.join("client-store.json").exists(),
            "draft writes must not touch client-store.json"
        );
        let draft_files: Vec<PathBuf> = std::fs::read_dir(dir.join("drafts"))
            .expect("read drafts dir")
            .map(|e| e.expect("entry").path())
            .collect();
        assert_eq!(draft_files.len(), 2, "expected 2 per-record draft files");
        #[cfg(unix)]
        for file in &draft_files {
            assert_mode_0600(file);
        }

        let mut reloaded = ClientStore::load(&dir).expect("reload per-record drafts");
        assert_eq!(
            reloaded.snapshot().prompt_drafts["local:s1"]["parts"][0],
            "draft one"
        );
        assert_eq!(
            reloaded.snapshot().interview_drafts["[\"local:s1\",\"req-1\"]"]["feedback"],
            "hi"
        );

        // Deleting a draft removes its individual record file.
        reloaded
            .put_entry(ClientStoreNamespace::PromptDrafts, "local:s1".to_string(), None)
            .expect("delete prompt draft");
        let remaining: Vec<PathBuf> = std::fs::read_dir(dir.join("drafts"))
            .expect("read drafts dir")
            .map(|e| e.expect("entry").path())
            .collect();
        assert_eq!(remaining.len(), 1, "deleting draft must remove its record file");

        let reloaded2 = ClientStore::load(&dir).expect("reload after delete");
        assert!(!reloaded2.snapshot().prompt_drafts.contains_key("local:s1"));
        assert!(reloaded2
            .snapshot()
            .interview_drafts
            .contains_key("[\"local:s1\",\"req-1\"]"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn content_addressed_attachment_dedup_across_rewrites_stashes_and_drafts() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-attachment-dedup-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
        let mut store = ClientStore::load(&dir).expect("load fresh store");

        // Write draft with the same image in active payload and recall_stash.
        let draft1 = json!({
            "parts": ["first"],
            "images": [{ "media_type": "image/png", "data_base64": png_b64 }],
            "recall_stash": {
                "parts": ["stashed"],
                "images": [{ "media_type": "image/png", "data_base64": png_b64 }]
            }
        });
        store
            .put_entry(
                ClientStoreNamespace::PromptDrafts,
                "local:s1".to_string(),
                Some(draft1.clone()),
            )
            .expect("write draft 1");

        // Rewrite draft 1 and write a second draft referencing the exact same image.
        let draft1_v2 = json!({
            "parts": ["first edited"],
            "images": [{ "media_type": "image/png", "data_base64": png_b64 }],
            "recall_stash": {
                "parts": ["stashed"],
                "images": [{ "media_type": "image/png", "data_base64": png_b64 }]
            }
        });
        store
            .put_entry(
                ClientStoreNamespace::PromptDrafts,
                "local:s1".to_string(),
                Some(draft1_v2.clone()),
            )
            .expect("rewrite draft 1");
        store
            .put_entry(
                ClientStoreNamespace::PromptDrafts,
                "local:s2".to_string(),
                Some(json!({
                    "parts": ["second"],
                    "images": [{ "media_type": "image/png", "data_base64": png_b64 }]
                })),
            )
            .expect("write draft 2");

        // Exactly ONE blob file should exist under draft-attachments/.
        let blobs: Vec<PathBuf> = std::fs::read_dir(dir.join("draft-attachments"))
            .expect("read attachments dir")
            .map(|e| e.expect("entry").path())
            .collect();
        assert_eq!(blobs.len(), 1, "identical image bytes must be deduplicated to one blob");
        #[cfg(unix)]
        assert_mode_0600(&blobs[0]);

        // Record JSON on disk must reference blob_sha256 instead of embedding data_base64.
        let draft_files: Vec<PathBuf> = std::fs::read_dir(dir.join("drafts"))
            .expect("read drafts dir")
            .map(|e| e.expect("entry").path())
            .collect();
        for path in &draft_files {
            let raw = std::fs::read_to_string(path).expect("read draft file");
            assert!(
                !raw.contains(png_b64),
                "draft record should reference attachment by digest, not inline base64"
            );
            assert!(raw.contains(BLOB_SHA256_FIELD));
        }

        // Reloading hydrates the full base64 image losslessly.
        let mut reloaded = ClientStore::load(&dir).expect("reload store");
        assert_eq!(reloaded.snapshot().prompt_drafts["local:s1"], draft1_v2);
        assert_eq!(
            reloaded.snapshot().prompt_drafts["local:s2"]["images"][0]["data_base64"],
            png_b64
        );

        // Deleting s1 keeps the blob because s2 still references it.
        reloaded
            .put_entry(ClientStoreNamespace::PromptDrafts, "local:s1".to_string(), None)
            .expect("delete s1");
        assert!(blobs[0].is_file(), "blob must remain while s2 references it");

        // Deleting s2 removes the now-unreferenced blob.
        reloaded
            .put_entry(ClientStoreNamespace::PromptDrafts, "local:s2".to_string(), None)
            .expect("delete s2");
        assert!(!blobs[0].exists(), "unreferenced blob should be pruned");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_drafts_in_client_store_migrate_once_to_per_record_files() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-legacy-draft-migration-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
        let legacy = json!({
            "prompt_drafts": {
                "local:legacy": {
                    "parts": ["migrated draft"],
                    "images": [{ "media_type": "image/png", "data_base64": png_b64 }]
                }
            },
            "interview_drafts": {
                "[\"local:legacy\",\"req-9\"]": {
                    "fingerprint": "fp9",
                    "index": 1,
                    "answers": [],
                    "feedback": "looks good"
                }
            },
            "view_strips": { "local:legacy": { "ids": ["chat"] } },
            "workbench_tabs": {},
            "preferences": { "theme_id": "rose-pine" }
        });
        std::fs::write(
            dir.join("client-store.json"),
            serde_json::to_vec_pretty(&legacy).expect("serialize legacy"),
        )
        .expect("write legacy client-store");

        let store = ClientStore::load(&dir).expect("load and migrate legacy store");
        assert_eq!(
            store.snapshot().prompt_drafts["local:legacy"]["parts"][0],
            "migrated draft"
        );
        assert_eq!(
            store.snapshot().prompt_drafts["local:legacy"]["images"][0]["data_base64"],
            png_b64
        );
        assert_eq!(
            store.snapshot().interview_drafts["[\"local:legacy\",\"req-9\"]"]["feedback"],
            "looks good"
        );
        assert_eq!(
            store.snapshot().preferences.theme_id.as_deref(),
            Some("rose-pine")
        );

        // client-store.json must now be rewritten without prompt_drafts / interview_drafts.
        let rewritten: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.join("client-store.json")).expect("read client-store"),
        )
        .expect("parse rewritten client-store");
        assert!(rewritten.get("prompt_drafts").is_none());
        assert!(rewritten.get("interview_drafts").is_none());
        assert_eq!(rewritten["preferences"]["theme_id"], "rose-pine");

        // Per-record draft files and attachment blob exist on disk.
        let draft_count = std::fs::read_dir(dir.join("drafts"))
            .expect("read drafts dir")
            .count();
        assert_eq!(draft_count, 2);
        let blob_count = std::fs::read_dir(dir.join("draft-attachments"))
            .expect("read draft-attachments dir")
            .count();
        assert_eq!(blob_count, 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn malformed_draft_record_is_quarantined_independently_and_future_schema_fails() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-corrupt-draft-record-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let mut store = ClientStore::load(&dir).expect("init store");
        store
            .put_entry(
                ClientStoreNamespace::PromptDrafts,
                "local:healthy".to_string(),
                Some(json!({ "parts": ["still intact"], "images": [] })),
            )
            .expect("write healthy draft");

        // Write a corrupt draft record alongside the healthy one.
        let corrupt_path = dir.join("drafts").join("prompt-bad.json");
        std::fs::write(&corrupt_path, b"{ truncated json").expect("write corrupt draft");

        let recovered = ClientStore::load(&dir).expect("recover corrupt draft record");
        assert_eq!(
            recovered.snapshot().prompt_drafts["local:healthy"]["parts"][0],
            "still intact"
        );
        assert!(!corrupt_path.exists());
        assert_eq!(recovered.recovery_warnings().len(), 1);
        let warn = &recovered.recovery_warnings()[0];
        assert_eq!(warn.affected_data, "draft_record");
        let qpath = PathBuf::from(&warn.quarantine_path);
        assert!(qpath.is_file());
        #[cfg(unix)]
        assert_mode_0600(&qpath);

        // Unsupported schema_version (both 0 and > CURRENT) fails without quarantining.
        for bad_ver in [0_u64, 99_u64] {
            let bad_schema_path = dir.join("drafts").join("prompt-badschema.json");
            let payload = serde_json::to_vec_pretty(&json!({
                "schema_version": bad_ver,
                "namespace": "prompt_drafts",
                "key": "local:badver",
                "value": {}
            }))
            .expect("serialize bad schema");
            std::fs::write(&bad_schema_path, &payload).expect("write bad schema draft");

            let err = ClientStore::load(&dir)
                .err()
                .expect("unsupported draft schema_version must fail");
            assert!(err.to_string().contains("schema_version"));
            assert_eq!(
                std::fs::read(&bad_schema_path).expect("read untouched bad schema"),
                payload
            );
            std::fs::remove_file(&bad_schema_path).expect("cleanup bad schema");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_session_evidence_quarantine_does_not_resurrect_legacy_evidence_on_reload() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-no-resurrect-evidence-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let legacy_entry = sample_evidence_entry("/tmp/repo/stale-legacy.rs");
        let legacy_client = json!({
            "preferences": { "theme_id": "default" },
            "session_evidence": {
                "local:s1": [legacy_entry]
            }
        });
        std::fs::write(
            dir.join("client-store.json"),
            serde_json::to_vec_pretty(&legacy_client).expect("serialize legacy client"),
        )
        .expect("write legacy client-store");
        std::fs::write(dir.join("session-evidence.json"), b"{corrupt")
            .expect("write corrupt session-evidence");

        // First load quarantines corrupt session-evidence.json and writes empty replacement.
        let first = ClientStore::load(&dir).expect("first load recovers");
        assert!(first.session_evidence("local:s1").is_empty());
        assert_eq!(first.recovery_warnings().len(), 1);
        assert!(dir.join("session-evidence.json").is_file());

        // Second load must NOT resurrect stale embedded legacy evidence from client-store.json.
        let second = ClientStore::load(&dir).expect("second load");
        assert!(second.recovery_warnings().is_empty());
        assert!(second.session_evidence("local:s1").is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn schema_version_zero_is_rejected_without_quarantine() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-schema-zero-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let zero_client = serde_json::to_vec_pretty(&json!({
            "schema_version": 0,
            "preferences": { "theme_id": "v0" }
        }))
        .expect("serialize schema 0");
        let client_path = dir.join("client-store.json");
        std::fs::write(&client_path, &zero_client).expect("write schema 0");

        let err = ClientStore::load(&dir)
            .err()
            .expect("schema_version 0 must fail without quarantine");
        assert!(err.to_string().contains("schema_version"));
        assert_eq!(std::fs::read(&client_path).expect("read client"), zero_client);
        assert!(list_corrupt_files(&dir, "client-store").is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_draft_record_write_rolls_back_newly_created_unreferenced_blobs() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-draft-rollback-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let shared_b64 = base64::engine::general_purpose::STANDARD.encode(b"shared-image-bytes");
        let new_b64 = base64::engine::general_purpose::STANDARD.encode(b"newly-created-image-bytes");
        let shared_digest = sha256_hex(b"shared-image-bytes");
        let new_digest = sha256_hex(b"newly-created-image-bytes");

        let mut store = ClientStore::load(&dir).expect("load fresh store");
        store
            .put_entry(
                ClientStoreNamespace::PromptDrafts,
                "local:keep".to_string(),
                Some(json!({
                    "parts": ["existing draft"],
                    "images": [{ "media_type": "image/png", "data_base64": shared_b64 }]
                })),
            )
            .expect("write existing draft");
        assert!(dir.join("draft-attachments").join(&shared_digest).is_file());

        // Block the target record path with a directory so atomic_write_0600's rename fails
        // after externalize_attachments has written the new blob.
        let blocked_record_path = store.drafts.record_path(DraftNamespace::Prompt, "local:fail");
        std::fs::create_dir_all(&blocked_record_path).expect("create blocking dir");

        let err = store
            .put_entry(
                ClientStoreNamespace::PromptDrafts,
                "local:fail".to_string(),
                Some(json!({
                    "parts": ["failing draft"],
                    "images": [
                        { "media_type": "image/png", "data_base64": shared_b64 },
                        { "media_type": "image/png", "data_base64": new_b64 }
                    ]
                })),
            )
            .err()
            .expect("record write into directory target must fail");
        assert!(
            err.to_string().contains("draft record"),
            "unexpected error: {err:#}"
        );

        assert!(
            !dir.join("draft-attachments").join(&new_digest).exists(),
            "newly created unreferenced blob must be rolled back on failed record write"
        );
        assert!(
            dir.join("draft-attachments").join(&shared_digest).is_file(),
            "blob referenced by existing draft must be preserved on failed record write"
        );
        assert!(!store.snapshot().prompt_drafts.contains_key("local:fail"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clean_hydration_collects_orphaned_blobs_while_preserving_referenced_blobs() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-orphan-gc-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let kept_b64 = base64::engine::general_purpose::STANDARD.encode(b"referenced-blob-bytes");
        let kept_digest = sha256_hex(b"referenced-blob-bytes");
        let orphan_digest = sha256_hex(b"preexisting-orphan-bytes");

        let mut store = ClientStore::load(&dir).expect("load fresh store");
        store
            .put_entry(
                ClientStoreNamespace::PromptDrafts,
                "local:s1".to_string(),
                Some(json!({
                    "parts": ["with attachment"],
                    "images": [{ "media_type": "image/png", "data_base64": kept_b64 }]
                })),
            )
            .expect("write draft");

        let orphan_path = dir.join("draft-attachments").join(&orphan_digest);
        std::fs::write(&orphan_path, b"preexisting-orphan-bytes").expect("write orphan blob");
        assert!(orphan_path.is_file());

        // When hydration encounters a corrupt draft record, orphan collection must be skipped
        // conservatively so blobs are not prematurely removed during recovery.
        let corrupt_path = dir.join("drafts").join("prompt-corrupt.json");
        std::fs::write(&corrupt_path, b"{ broken").expect("write corrupt draft");
        let recovered = ClientStore::load(&dir).expect("load with corrupt draft");
        assert_eq!(recovered.recovery_warnings().len(), 1);
        assert!(
            orphan_path.is_file(),
            "orphan blob must not be collected when hydration quarantined a record"
        );
        assert!(dir.join("draft-attachments").join(&kept_digest).is_file());

        // While the quarantined `.corrupt-` file remains in drafts/, subsequent launches
        // must continue suppressing destructive blob GC so attachments referenced by the
        // quarantined record are preserved for manual recovery.
        let still_quarantined = ClientStore::load(&dir).expect("reload while quarantined");
        assert!(still_quarantined.recovery_warnings().is_empty());
        assert!(
            orphan_path.is_file(),
            "orphan blob must remain preserved while any .corrupt- file exists in drafts/"
        );

        // Once the quarantined file is cleared, the next clean hydration collects the orphan
        // while preserving the referenced blob.
        std::fs::remove_file(&recovered.recovery_warnings()[0].quarantine_path)
            .expect("remove quarantined draft record");
        let clean = ClientStore::load(&dir).expect("clean reload");
        assert!(clean.recovery_warnings().is_empty());
        assert!(
            !orphan_path.exists(),
            "clean hydration must collect unreferenced orphan blob"
        );
        assert!(
            dir.join("draft-attachments").join(&kept_digest).is_file(),
            "clean hydration must preserve referenced blob"
        );
        assert_eq!(
            clean.snapshot().prompt_drafts["local:s1"]["images"][0]["data_base64"],
            kept_b64
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn preexisting_corrupt_quarantine_file_preserves_attachment_blobs_across_restarts() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-preexisting-corrupt-blob-gc-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let kept_b64 = base64::engine::general_purpose::STANDARD.encode(b"healthy-attachment");
        let kept_digest = sha256_hex(b"healthy-attachment");
        let quarantined_bytes = b"quarantined-record-attachment";
        let quarantined_digest = sha256_hex(quarantined_bytes);

        let mut store = ClientStore::load(&dir).expect("load fresh store");
        store
            .put_entry(
                ClientStoreNamespace::PromptDrafts,
                "local:healthy".to_string(),
                Some(json!({
                    "parts": ["healthy"],
                    "images": [{ "media_type": "image/png", "data_base64": kept_b64 }]
                })),
            )
            .expect("write healthy draft");

        // Place a pre-existing quarantined `.corrupt-` record in drafts/ and its blob in
        // draft-attachments/ (as left behind by an earlier launch's quarantine).
        let quarantined_blob_path = dir.join("draft-attachments").join(&quarantined_digest);
        std::fs::write(&quarantined_blob_path, quarantined_bytes)
            .expect("write quarantined attachment blob");
        let preexisting_corrupt = dir
            .join("drafts")
            .join("prompt-lost.corrupt-1700000000-deadbeef.json");
        std::fs::write(
            &preexisting_corrupt,
            format!(
                "{{\"schema_version\":1,\"namespace\":\"prompt_drafts\",\"key\":\"local:lost\",\"value\":{{\"images\":[{{\"blob_sha256\":\"{quarantined_digest}\"}}]}}"
            ),
        )
        .expect("write preexisting corrupt record");

        // Multiple subsequent launches must suppress blob GC and preserve the blob.
        for attempt in 0..2 {
            let reloaded = ClientStore::load(&dir).expect("reload with preexisting corrupt file");
            assert!(
                reloaded.recovery_warnings().is_empty(),
                "preexisting .corrupt- file must not emit duplicate warnings (attempt {attempt})"
            );
            assert!(
                quarantined_blob_path.is_file(),
                "quarantined record's attachment blob must survive restart {attempt}"
            );
            assert!(dir.join("draft-attachments").join(&kept_digest).is_file());
        }

        // Removing the quarantined file re-enables orphan GC on the next launch.
        std::fs::remove_file(&preexisting_corrupt).expect("remove quarantined file");
        let cleaned = ClientStore::load(&dir).expect("reload after clearing quarantine");
        assert!(!quarantined_blob_path.exists());
        assert!(dir.join("draft-attachments").join(&kept_digest).is_file());
        assert_eq!(
            cleaned.snapshot().prompt_drafts["local:healthy"]["images"][0]["data_base64"],
            kept_b64
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn external_on_disk_draft_record_protects_blob_during_rollback_prune_and_gc() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-cross-process-blob-protect-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let shared_bytes = b"shared-across-processes";
        let shared_b64 = base64::engine::general_purpose::STANDARD.encode(shared_bytes);
        let shared_digest = sha256_hex(shared_bytes);

        let rollback_bytes = b"rollback-protected-by-peer";
        let rollback_digest = sha256_hex(rollback_bytes);

        let mut store = ClientStore::load(&dir).expect("load fresh store");
        store
            .put_entry(
                ClientStoreNamespace::PromptDrafts,
                "local:mine".to_string(),
                Some(json!({
                    "parts": ["mine"],
                    "images": [{ "media_type": "image/png", "data_base64": shared_b64 }]
                })),
            )
            .expect("write local:mine");

        // Simulate a second process writing two draft records directly on disk AFTER `store`
        // was loaded (so `store.drafts.record_digests` has no knowledge of them).
        let peer_shared_record = DraftRecordFile {
            schema_version: CURRENT_STORE_SCHEMA_VERSION,
            namespace: DraftNamespace::Prompt.as_str().to_string(),
            key: "local:peer-shared".to_string(),
            value: json!({
                "parts": ["peer shared"],
                "images": [{ "media_type": "image/png", "blob_sha256": shared_digest }]
            }),
        };
        std::fs::write(
            store
                .drafts
                .record_path(DraftNamespace::Prompt, "local:peer-shared"),
            serde_json::to_vec_pretty(&peer_shared_record).expect("serialize peer shared"),
        )
        .expect("write peer shared record");

        let rollback_blob_path = dir.join("draft-attachments").join(&rollback_digest);
        std::fs::write(&rollback_blob_path, rollback_bytes).expect("write rollback blob");
        let peer_rollback_record = DraftRecordFile {
            schema_version: CURRENT_STORE_SCHEMA_VERSION,
            namespace: DraftNamespace::Prompt.as_str().to_string(),
            key: "local:peer-rollback".to_string(),
            value: json!({
                "parts": ["peer rollback"],
                "images": [{ "media_type": "image/png", "blob_sha256": rollback_digest }]
            }),
        };
        std::fs::write(
            store
                .drafts
                .record_path(DraftNamespace::Prompt, "local:peer-rollback"),
            serde_json::to_vec_pretty(&peer_rollback_record).expect("serialize peer rollback"),
        )
        .expect("write peer rollback record");

        // 1. Deleting `local:mine` in this process must NOT prune `shared_digest` because
        //    the peer's on-disk draft record still references it.
        store
            .put_entry(ClientStoreNamespace::PromptDrafts, "local:mine".to_string(), None)
            .expect("delete local:mine");
        assert!(
            dir.join("draft-attachments").join(&shared_digest).is_file(),
            "blob referenced by another on-disk draft record must not be pruned"
        );

        // 2. Rollback of `rollback_digest` must NOT delete it because the peer's on-disk
        //    draft record references it.
        let lock = acquire_draft_lock(&store.drafts.lock_path).expect("acquire draft lock");
        let mut created = BTreeSet::new();
        created.insert(rollback_digest.clone());
        store.drafts.rollback_created_blobs(&lock, &created);
        assert!(
            rollback_blob_path.is_file(),
            "blob referenced by another on-disk draft record must not be deleted during rollback"
        );

        // 3. Startup orphan GC on the stale in-memory store must NOT delete either peer blob.
        store.drafts.collect_orphaned_blobs(&lock);
        drop(lock);
        assert!(
            dir.join("draft-attachments").join(&shared_digest).is_file(),
            "startup GC must preserve blob referenced by peer on-disk record"
        );
        assert!(
            rollback_blob_path.is_file(),
            "startup GC must preserve rollback blob referenced by peer on-disk record"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn draft_load_skips_lock_when_unused_and_waits_for_lock_before_gc() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-lock-guarded-gc-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        // 1. Fresh state dir with neither drafts/ nor draft-attachments/ returns an empty
        //    store immediately without creating `.drafts.lock` or running GC.
        let empty = ClientStore::load(&dir).expect("load unused state dir");
        assert!(empty.snapshot().prompt_drafts.is_empty());
        assert!(empty.snapshot().interview_drafts.is_empty());
        assert!(
            !dir.join(".drafts.lock").exists(),
            "loading an unused state dir must not create .drafts.lock"
        );

        // 2. Simulate a peer holding `.drafts.lock` after creating `draft-attachments/<digest>`
        //    but before publishing the referencing draft record in `drafts/`.
        let peer_bytes = b"peer-in-flight-attachment";
        let peer_b64 = base64::engine::general_purpose::STANDARD.encode(peer_bytes);
        let peer_digest = sha256_hex(peer_bytes);

        let peer_lock = acquire_draft_lock(&dir.join(".drafts.lock")).expect("acquire peer lock");
        let attachments_dir = dir.join("draft-attachments");
        std::fs::create_dir_all(&attachments_dir).expect("create draft-attachments dir");
        let blob_path = attachments_dir.join(&peer_digest);
        std::fs::write(&blob_path, peer_bytes).expect("write in-flight blob");

        let (tx, rx) = std::sync::mpsc::channel();
        let loader_dir = dir.clone();
        let loader = std::thread::spawn(move || {
            let res = ClientStore::load(&loader_dir);
            let _ = tx.send(res);
        });

        // While the peer holds `.drafts.lock`, the loader must block before scanning/GC
        // and must not delete the unpublished blob.
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(150)).is_err(),
            "ClientStore::load must wait on .drafts.lock before scanning or running GC"
        );
        assert!(
            blob_path.is_file(),
            "in-flight attachment blob must not be collected while peer holds .drafts.lock"
        );

        // Peer finishes publishing its draft record and releases `.drafts.lock`.
        let drafts_dir = dir.join("drafts");
        std::fs::create_dir_all(&drafts_dir).expect("create drafts dir");
        let record_path = drafts_dir.join(format!(
            "{}-{}.json",
            DraftNamespace::Prompt.file_prefix(),
            sha256_hex("local:peer-flight".as_bytes())
        ));
        let peer_record = DraftRecordFile {
            schema_version: CURRENT_STORE_SCHEMA_VERSION,
            namespace: DraftNamespace::Prompt.as_str().to_string(),
            key: "local:peer-flight".to_string(),
            value: json!({
                "parts": ["from peer"],
                "images": [{ "media_type": "image/png", "blob_sha256": peer_digest }]
            }),
        };
        std::fs::write(
            &record_path,
            serde_json::to_vec_pretty(&peer_record).expect("serialize peer record"),
        )
        .expect("write peer record");
        drop(peer_lock);

        let loaded = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("loader must finish once .drafts.lock is released")
            .expect("load after peer release");
        loader.join().expect("join loader thread");

        assert!(
            blob_path.is_file(),
            "published peer attachment blob must survive startup GC"
        );
        assert_eq!(
            loaded.snapshot().prompt_drafts["local:peer-flight"]["images"][0]["data_base64"],
            peer_b64
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_migration_preserves_concurrent_peer_record_under_draft_lock() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-legacy-migration-race-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        // 1. Startup draft scan completes on an empty state dir and releases its lock,
        //    leaving in-memory `drafts` with no knowledge of any peer records.
        let mut warnings = Vec::new();
        let mut drafts =
            DraftRecordStore::load_with_quarantine(&dir, &quarantine_corrupt_file, &mut warnings)
                .expect("load empty draft store");
        assert!(warnings.is_empty());

        // 2. A concurrent peer acquires `.drafts.lock` before legacy migration commits.
        let peer_lock = acquire_draft_lock(&dir.join(".drafts.lock")).expect("acquire peer lock");

        let mut legacy_prompt = BTreeMap::new();
        legacy_prompt.insert(
            "local:raced".to_string(),
            json!({ "parts": ["stale legacy prompt"] }),
        );
        legacy_prompt.insert(
            "local:legacy-only".to_string(),
            json!({ "parts": ["migrated legacy-only prompt"] }),
        );
        let mut legacy_interview = BTreeMap::new();
        legacy_interview.insert(
            "[\"local:raced\",\"req-1\"]".to_string(),
            json!({
                "fingerprint": "fp-stale",
                "index": 0,
                "answers": [],
                "feedback": "stale legacy interview"
            }),
        );

        let (tx, rx) = std::sync::mpsc::channel();
        let migrator = std::thread::spawn(move || {
            let mut thread_warnings = Vec::new();
            let res = drafts.migrate_legacy_drafts(
                legacy_prompt,
                legacy_interview,
                &quarantine_corrupt_file,
                &mut thread_warnings,
            );
            let _ = tx.send(res.map(|()| (drafts, thread_warnings)));
        });

        // Migration must wait for `.drafts.lock` while the peer is publishing.
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(150)).is_err(),
            "legacy migration must wait on .drafts.lock before checking or writing records"
        );

        // 3. Peer writes newer prompt (with attachment blob) and interview records on disk,
        //    then releases `.drafts.lock`.
        let peer_bytes = b"newer-peer-attachment";
        let peer_b64 = base64::engine::general_purpose::STANDARD.encode(peer_bytes);
        let peer_digest = sha256_hex(peer_bytes);

        let drafts_dir = dir.join("drafts");
        let attachments_dir = dir.join("draft-attachments");
        std::fs::create_dir_all(&drafts_dir).expect("create drafts dir");
        std::fs::create_dir_all(&attachments_dir).expect("create draft-attachments dir");
        std::fs::write(attachments_dir.join(&peer_digest), peer_bytes)
            .expect("write peer attachment blob");

        let peer_prompt_path = drafts_dir.join(format!(
            "{}-{}.json",
            DraftNamespace::Prompt.file_prefix(),
            sha256_hex("local:raced".as_bytes())
        ));
        let peer_prompt = DraftRecordFile {
            schema_version: CURRENT_STORE_SCHEMA_VERSION,
            namespace: DraftNamespace::Prompt.as_str().to_string(),
            key: "local:raced".to_string(),
            value: json!({
                "parts": ["newer peer prompt"],
                "images": [{ "media_type": "image/png", "blob_sha256": peer_digest }]
            }),
        };
        std::fs::write(
            &peer_prompt_path,
            serde_json::to_vec_pretty(&peer_prompt).expect("serialize peer prompt"),
        )
        .expect("write peer prompt record");

        let peer_interview_path = drafts_dir.join(format!(
            "{}-{}.json",
            DraftNamespace::Interview.file_prefix(),
            sha256_hex("[\"local:raced\",\"req-1\"]".as_bytes())
        ));
        let peer_interview = DraftRecordFile {
            schema_version: CURRENT_STORE_SCHEMA_VERSION,
            namespace: DraftNamespace::Interview.as_str().to_string(),
            key: "[\"local:raced\",\"req-1\"]".to_string(),
            value: json!({
                "fingerprint": "fp-peer",
                "index": 2,
                "answers": ["yes"],
                "feedback": "newer peer interview"
            }),
        };
        std::fs::write(
            &peer_interview_path,
            serde_json::to_vec_pretty(&peer_interview).expect("serialize peer interview"),
        )
        .expect("write peer interview record");

        drop(peer_lock);

        // 4. Migration completes: peer's newer records are preserved on disk and loaded
        //    into in-memory state, while non-conflicting legacy drafts are migrated.
        let (migrated, thread_warnings) = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("migration must finish once .drafts.lock is released")
            .expect("migration should succeed");
        migrator.join().expect("join migrator thread");

        assert!(thread_warnings.is_empty());
        assert_eq!(
            migrated.prompt_drafts["local:raced"]["parts"][0],
            "newer peer prompt"
        );
        assert_eq!(
            migrated.prompt_drafts["local:raced"]["images"][0]["data_base64"],
            peer_b64
        );
        assert_eq!(
            migrated.interview_drafts["[\"local:raced\",\"req-1\"]"]["feedback"],
            "newer peer interview"
        );
        assert_eq!(
            migrated.prompt_drafts["local:legacy-only"]["parts"][0],
            "migrated legacy-only prompt"
        );

        // Reloading from disk confirms the peer's newer records were never overwritten.
        let reloaded = ClientStore::load(&dir).expect("reload store after migration");
        assert_eq!(
            reloaded.snapshot().prompt_drafts["local:raced"]["parts"][0],
            "newer peer prompt"
        );
        assert_eq!(
            reloaded.snapshot().prompt_drafts["local:raced"]["images"][0]["data_base64"],
            peer_b64
        );
        assert_eq!(
            reloaded.snapshot().interview_drafts["[\"local:raced\",\"req-1\"]"]["feedback"],
            "newer peer interview"
        );
        assert_eq!(
            reloaded.snapshot().prompt_drafts["local:legacy-only"]["parts"][0],
            "migrated legacy-only prompt"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_migration_does_not_resurrect_draft_migrated_and_deleted_by_peer() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-legacy-no-resurrect-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let client_path = dir.join("client-store.json");
        let legacy_payload = json!({
            "schema_version": CURRENT_STORE_SCHEMA_VERSION,
            "prompt_drafts": {
                "local:deleted": { "parts": ["should stay deleted"] },
                "local:kept": { "parts": ["kept draft"] }
            },
            "interview_drafts": {
                "[\"local:deleted\",\"req-1\"]": {
                    "fingerprint": "fp-del",
                    "index": 0,
                    "answers": [],
                    "feedback": "should stay deleted"
                }
            },
            "preferences": { "theme_id": "legacy" }
        });
        std::fs::write(
            &client_path,
            serde_json::to_vec_pretty(&legacy_payload).expect("serialize legacy client-store"),
        )
        .expect("write legacy client-store");

        // Hold `.drafts.lock` before spawning the loader. Because `drafts/` and
        // `draft-attachments/` do not exist yet, `ClientStore::load` reads the legacy
        // `client-store.json`, skips the initial draft scan lock, and blocks when acquiring
        // `.drafts.lock` for migration.
        let peer_lock = acquire_draft_lock(&dir.join(".drafts.lock")).expect("acquire peer lock");

        let (tx, rx) = std::sync::mpsc::channel();
        let loader_dir = dir.clone();
        let loader = std::thread::spawn(move || {
            let res = ClientStore::load(&loader_dir);
            let _ = tx.send(res);
        });

        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(150)).is_err(),
            "ClientStore::load must wait on .drafts.lock before migrating legacy drafts"
        );

        // Peer migrates legacy drafts, strips `client-store.json`, and deletes `local:deleted`
        // (leaving only `local:kept`) before releasing `.drafts.lock`.
        let drafts_dir = dir.join("drafts");
        std::fs::create_dir_all(&drafts_dir).expect("create drafts dir");
        let kept_path = drafts_dir.join(format!(
            "{}-{}.json",
            DraftNamespace::Prompt.file_prefix(),
            sha256_hex("local:kept".as_bytes())
        ));
        let kept_record = DraftRecordFile {
            schema_version: CURRENT_STORE_SCHEMA_VERSION,
            namespace: DraftNamespace::Prompt.as_str().to_string(),
            key: "local:kept".to_string(),
            value: json!({ "parts": ["kept draft"] }),
        };
        std::fs::write(
            &kept_path,
            serde_json::to_vec_pretty(&kept_record).expect("serialize kept record"),
        )
        .expect("write kept record");

        let stripped_client = json!({
            "schema_version": CURRENT_STORE_SCHEMA_VERSION,
            "view_strips": {},
            "workbench_tabs": {},
            "preferences": { "theme_id": "peer-updated" }
        });
        atomic_write_0600(
            &client_path,
            "client store",
            &serde_json::to_vec_pretty(&stripped_client).expect("serialize stripped client"),
        )
        .expect("rewrite client-store without legacy drafts");
        drop(peer_lock);

        let loaded = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("loader must finish once .drafts.lock is released")
            .expect("loader should succeed");
        loader.join().expect("join loader thread");

        let deleted_prompt_path = drafts_dir.join(format!(
            "{}-{}.json",
            DraftNamespace::Prompt.file_prefix(),
            sha256_hex("local:deleted".as_bytes())
        ));
        let deleted_interview_path = drafts_dir.join(format!(
            "{}-{}.json",
            DraftNamespace::Interview.file_prefix(),
            sha256_hex("[\"local:deleted\",\"req-1\"]".as_bytes())
        ));
        assert!(
            !deleted_prompt_path.exists(),
            "deleted prompt draft must not be resurrected on disk"
        );
        assert!(
            !deleted_interview_path.exists(),
            "deleted interview draft must not be resurrected on disk"
        );
        assert!(
            !loaded.snapshot().prompt_drafts.contains_key("local:deleted"),
            "deleted prompt draft must not appear in loaded snapshot"
        );
        assert!(
            !loaded
                .snapshot()
                .interview_drafts
                .contains_key("[\"local:deleted\",\"req-1\"]"),
            "deleted interview draft must not appear in loaded snapshot"
        );
        assert_eq!(
            loaded.snapshot().prompt_drafts["local:kept"]["parts"][0],
            "kept draft"
        );
        assert_eq!(
            loaded.snapshot().preferences.theme_id.as_deref(),
            Some("peer-updated")
        );

        let reloaded = ClientStore::load(&dir).expect("reload store");
        assert!(!reloaded.snapshot().prompt_drafts.contains_key("local:deleted"));
        assert!(
            !reloaded
                .snapshot()
                .interview_drafts
                .contains_key("[\"local:deleted\",\"req-1\"]")
        );
        assert_eq!(
            reloaded.snapshot().prompt_drafts["local:kept"]["parts"][0],
            "kept draft"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_migration_quarantines_corrupt_conflict_and_persists_legacy_fallback() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-legacy-corrupt-conflict-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let fallback_bytes = b"legacy-fallback-attachment";
        let fallback_b64 = base64::engine::general_purpose::STANDARD.encode(fallback_bytes);

        let client_path = dir.join("client-store.json");
        let legacy_payload = json!({
            "schema_version": CURRENT_STORE_SCHEMA_VERSION,
            "prompt_drafts": {
                "local:corrupt-conflict": {
                    "parts": ["valid legacy prompt fallback"],
                    "images": [{ "media_type": "image/png", "data_base64": fallback_b64 }]
                }
            },
            "interview_drafts": {
                "[\"local:corrupt-conflict\",\"req-1\"]": {
                    "fingerprint": "fp-fallback",
                    "index": 1,
                    "answers": ["a1"],
                    "feedback": "valid legacy interview fallback"
                }
            },
            "preferences": { "theme_id": "default" }
        });
        std::fs::write(
            &client_path,
            serde_json::to_vec_pretty(&legacy_payload).expect("serialize legacy client-store"),
        )
        .expect("write legacy client-store");

        // Hold `.drafts.lock` while `drafts/` does not yet exist so `ClientStore::load`
        // passes the initial draft scan and blocks at the migration lock; then plant
        // corrupt conflicting records on disk so `migrate_legacy_drafts_locked` hits the
        // `exists == true` -> `load_record_file` quarantine branch.
        let peer_lock = acquire_draft_lock(&dir.join(".drafts.lock")).expect("acquire peer lock");

        let (tx, rx) = std::sync::mpsc::channel();
        let loader_dir = dir.clone();
        let loader = std::thread::spawn(move || {
            let res = ClientStore::load(&loader_dir);
            let _ = tx.send(res);
        });

        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(150)).is_err(),
            "ClientStore::load must wait on .drafts.lock before migrating legacy drafts"
        );

        let drafts_dir = dir.join("drafts");
        std::fs::create_dir_all(&drafts_dir).expect("create drafts dir");
        let corrupt_prompt_path = drafts_dir.join(format!(
            "{}-{}.json",
            DraftNamespace::Prompt.file_prefix(),
            sha256_hex("local:corrupt-conflict".as_bytes())
        ));
        let corrupt_interview_path = drafts_dir.join(format!(
            "{}-{}.json",
            DraftNamespace::Interview.file_prefix(),
            sha256_hex("[\"local:corrupt-conflict\",\"req-1\"]".as_bytes())
        ));
        std::fs::write(&corrupt_prompt_path, b"{ truncated corrupt prompt")
            .expect("write corrupt prompt conflict");
        std::fs::write(&corrupt_interview_path, b"{ truncated corrupt interview")
            .expect("write corrupt interview conflict");
        drop(peer_lock);

        let loaded = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("loader must finish once .drafts.lock is released")
            .expect("migration should quarantine corrupt conflicts and persist legacy fallbacks");
        loader.join().expect("join loader thread");

        // Both corrupt conflicting records must be quarantined with warnings.
        assert_eq!(loaded.recovery_warnings().len(), 2);
        for warn in loaded.recovery_warnings() {
            assert_eq!(warn.affected_data, "draft_record");
            let qpath = PathBuf::from(&warn.quarantine_path);
            assert!(qpath.is_file(), "quarantine file must exist: {qpath:?}");
            #[cfg(unix)]
            assert_mode_0600(&qpath);
        }

        // Valid legacy fallbacks must be present in memory and persisted on disk.
        assert_eq!(
            loaded.snapshot().prompt_drafts["local:corrupt-conflict"]["parts"][0],
            "valid legacy prompt fallback"
        );
        assert_eq!(
            loaded.snapshot().prompt_drafts["local:corrupt-conflict"]["images"][0]["data_base64"],
            fallback_b64
        );
        assert_eq!(
            loaded.snapshot().interview_drafts["[\"local:corrupt-conflict\",\"req-1\"]"]["feedback"],
            "valid legacy interview fallback"
        );

        // `client-store.json` must have legacy draft fields stripped.
        let raw_client: Value = serde_json::from_slice(
            &std::fs::read(&client_path).expect("read rewritten client-store.json"),
        )
        .expect("parse rewritten client-store.json");
        assert!(raw_client.get("prompt_drafts").is_none());
        assert!(raw_client.get("interview_drafts").is_none());

        // Reloading from disk confirms both fallbacks were durably persisted instead of lost.
        let reloaded = ClientStore::load(&dir).expect("reload store after fallback persistence");
        assert!(reloaded.recovery_warnings().is_empty());
        assert_eq!(
            reloaded.snapshot().prompt_drafts["local:corrupt-conflict"]["parts"][0],
            "valid legacy prompt fallback"
        );
        assert_eq!(
            reloaded.snapshot().prompt_drafts["local:corrupt-conflict"]["images"][0]["data_base64"],
            fallback_b64
        );
        assert_eq!(
            reloaded.snapshot().interview_drafts["[\"local:corrupt-conflict\",\"req-1\"]"]["feedback"],
            "valid legacy interview fallback"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn draft_record_identity_mismatch_is_quarantined_on_load_and_replaced_by_legacy_fallback() {
        // 1. Normal load must quarantine records whose embedded key or namespace does not
        //    match their canonical filename.
        let load_dir = std::env::temp_dir().join(format!(
            "pt-store-identity-mismatch-load-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(load_dir.join("drafts")).expect("create drafts dir");

        let wrong_key_path = load_dir.join("drafts").join(format!(
            "{}-{}.json",
            DraftNamespace::Prompt.file_prefix(),
            sha256_hex("local:expected".as_bytes())
        ));
        let wrong_key_record = DraftRecordFile {
            schema_version: CURRENT_STORE_SCHEMA_VERSION,
            namespace: DraftNamespace::Prompt.as_str().to_string(),
            key: "local:impostor".to_string(),
            value: json!({ "parts": ["impostor prompt"] }),
        };
        std::fs::write(
            &wrong_key_path,
            serde_json::to_vec_pretty(&wrong_key_record).expect("serialize wrong key record"),
        )
        .expect("write wrong key record");

        let wrong_ns_path = load_dir.join("drafts").join(format!(
            "{}-{}.json",
            DraftNamespace::Interview.file_prefix(),
            sha256_hex("[\"local:expected\",\"req-1\"]".as_bytes())
        ));
        let wrong_ns_record = DraftRecordFile {
            schema_version: CURRENT_STORE_SCHEMA_VERSION,
            namespace: DraftNamespace::Prompt.as_str().to_string(),
            key: "[\"local:expected\",\"req-1\"]".to_string(),
            value: json!({ "parts": ["wrong namespace"] }),
        };
        std::fs::write(
            &wrong_ns_path,
            serde_json::to_vec_pretty(&wrong_ns_record).expect("serialize wrong ns record"),
        )
        .expect("write wrong ns record");

        let loaded_normal = ClientStore::load(&load_dir).expect("load with mismatched records");
        assert!(loaded_normal.snapshot().prompt_drafts.is_empty());
        assert!(loaded_normal.snapshot().interview_drafts.is_empty());
        assert!(!wrong_key_path.exists());
        assert!(!wrong_ns_path.exists());
        assert_eq!(loaded_normal.recovery_warnings().len(), 2);
        for warn in loaded_normal.recovery_warnings() {
            assert_eq!(warn.affected_data, "draft_record");
            let qpath = PathBuf::from(&warn.quarantine_path);
            assert!(qpath.is_file());
            #[cfg(unix)]
            assert_mode_0600(&qpath);
        }
        let _ = std::fs::remove_dir_all(&load_dir);

        // 2. During legacy migration, a decoded record at the expected path whose embedded
        //    key or namespace does not match must be quarantined and replaced by the legacy
        //    fallback instead of being treated as authoritative.
        let dir = std::env::temp_dir().join(format!(
            "pt-store-identity-mismatch-migrate-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let client_path = dir.join("client-store.json");
        let legacy_payload = json!({
            "schema_version": CURRENT_STORE_SCHEMA_VERSION,
            "prompt_drafts": {
                "local:target": { "parts": ["intended legacy prompt"] }
            },
            "interview_drafts": {
                "[\"local:target\",\"req-1\"]": {
                    "fingerprint": "fp-intended",
                    "index": 1,
                    "answers": ["yes"],
                    "feedback": "intended legacy interview"
                }
            },
            "preferences": { "theme_id": "default" }
        });
        std::fs::write(
            &client_path,
            serde_json::to_vec_pretty(&legacy_payload).expect("serialize legacy client-store"),
        )
        .expect("write legacy client-store");

        let peer_lock = acquire_draft_lock(&dir.join(".drafts.lock")).expect("acquire peer lock");

        let (tx, rx) = std::sync::mpsc::channel();
        let loader_dir = dir.clone();
        let loader = std::thread::spawn(move || {
            let res = ClientStore::load(&loader_dir);
            let _ = tx.send(res);
        });

        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(150)).is_err(),
            "ClientStore::load must wait on .drafts.lock before migrating legacy drafts"
        );

        let drafts_dir = dir.join("drafts");
        std::fs::create_dir_all(&drafts_dir).expect("create drafts dir");

        // Plant valid JSON records at the canonical paths for `local:target`, but with
        // mismatched embedded key (prompt) and mismatched embedded namespace (interview).
        let prompt_conflict_path = drafts_dir.join(format!(
            "{}-{}.json",
            DraftNamespace::Prompt.file_prefix(),
            sha256_hex("local:target".as_bytes())
        ));
        let mismatched_prompt = DraftRecordFile {
            schema_version: CURRENT_STORE_SCHEMA_VERSION,
            namespace: DraftNamespace::Prompt.as_str().to_string(),
            key: "local:other-key".to_string(),
            value: json!({ "parts": ["mismatched key record"] }),
        };
        std::fs::write(
            &prompt_conflict_path,
            serde_json::to_vec_pretty(&mismatched_prompt).expect("serialize mismatched prompt"),
        )
        .expect("write mismatched prompt");

        let interview_conflict_path = drafts_dir.join(format!(
            "{}-{}.json",
            DraftNamespace::Interview.file_prefix(),
            sha256_hex("[\"local:target\",\"req-1\"]".as_bytes())
        ));
        let mismatched_interview = DraftRecordFile {
            schema_version: CURRENT_STORE_SCHEMA_VERSION,
            namespace: DraftNamespace::Prompt.as_str().to_string(),
            key: "[\"local:target\",\"req-1\"]".to_string(),
            value: json!({ "parts": ["mismatched namespace record"] }),
        };
        std::fs::write(
            &interview_conflict_path,
            serde_json::to_vec_pretty(&mismatched_interview)
                .expect("serialize mismatched interview"),
        )
        .expect("write mismatched interview");

        drop(peer_lock);

        let loaded = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("loader must finish once .drafts.lock is released")
            .expect("migration should quarantine mismatched conflicts and persist legacy fallbacks");
        loader.join().expect("join loader thread");

        assert_eq!(loaded.recovery_warnings().len(), 2);
        for warn in loaded.recovery_warnings() {
            assert_eq!(warn.affected_data, "draft_record");
            let qpath = PathBuf::from(&warn.quarantine_path);
            assert!(qpath.is_file());
            #[cfg(unix)]
            assert_mode_0600(&qpath);
        }

        // Neither mismatched identity may leak into the snapshot.
        assert!(!loaded.snapshot().prompt_drafts.contains_key("local:other-key"));
        assert!(!loaded
            .snapshot()
            .prompt_drafts
            .contains_key("[\"local:target\",\"req-1\"]"));

        // Both intended legacy fallbacks must be loaded and durably persisted.
        assert_eq!(
            loaded.snapshot().prompt_drafts["local:target"]["parts"][0],
            "intended legacy prompt"
        );
        assert_eq!(
            loaded.snapshot().interview_drafts["[\"local:target\",\"req-1\"]"]["feedback"],
            "intended legacy interview"
        );

        let raw_client: Value = serde_json::from_slice(
            &std::fs::read(&client_path).expect("read rewritten client-store.json"),
        )
        .expect("parse rewritten client-store.json");
        assert!(raw_client.get("prompt_drafts").is_none());
        assert!(raw_client.get("interview_drafts").is_none());

        let reloaded = ClientStore::load(&dir).expect("reload after identity mismatch migration");
        assert!(reloaded.recovery_warnings().is_empty());
        assert_eq!(
            reloaded.snapshot().prompt_drafts["local:target"]["parts"][0],
            "intended legacy prompt"
        );
        assert_eq!(
            reloaded.snapshot().interview_drafts["[\"local:target\",\"req-1\"]"]["feedback"],
            "intended legacy interview"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupted_attachment_blob_is_rejected_on_hydration_and_replaced_during_migration() {
        // 1. Normal hydration must verify blob SHA-256 and quarantine the referencing record
        //    instead of silently returning corrupted attachment bytes.
        let hydrate_dir = std::env::temp_dir().join(format!(
            "pt-store-corrupt-blob-hydrate-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&hydrate_dir).expect("create temp dir");

        let intact_bytes = b"intact-attachment-bytes";
        let intact_b64 = base64::engine::general_purpose::STANDARD.encode(intact_bytes);
        let digest = sha256_hex(intact_bytes);

        let mut store = ClientStore::load(&hydrate_dir).expect("init store");
        store
            .put_entry(
                ClientStoreNamespace::PromptDrafts,
                "local:blob-check".to_string(),
                Some(json!({
                    "parts": ["draft with image"],
                    "images": [{ "media_type": "image/png", "data_base64": intact_b64 }]
                })),
            )
            .expect("persist draft with attachment");

        // Corrupt the digest-named blob on disk.
        let blob_path = hydrate_dir.join("draft-attachments").join(&digest);
        std::fs::write(&blob_path, b"tampered-corrupt-bytes").expect("corrupt blob");

        let reloaded = ClientStore::load(&hydrate_dir).expect("load with corrupted blob");
        assert!(
            !reloaded.snapshot().prompt_drafts.contains_key("local:blob-check"),
            "hydration must not silently return a draft referencing a corrupted blob"
        );
        assert_eq!(reloaded.recovery_warnings().len(), 1);
        assert_eq!(reloaded.recovery_warnings()[0].affected_data, "draft_record");
        let _ = std::fs::remove_dir_all(&hydrate_dir);

        // 2. Legacy migration with a corrupted digest-named blob (both with an existing
        //    referencing record and with only a pre-existing corrupted blob) must atomically
        //    replace the blob from the intact legacy payload with 0600 permissions before
        //    clearing the legacy source.
        for plant_existing_record in [true, false] {
            let dir = std::env::temp_dir().join(format!(
                "pt-store-corrupt-blob-migrate-{plant_existing_record}-{}",
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&dir).expect("create temp dir");

            let legacy_bytes = b"intact-legacy-attachment-payload";
            let legacy_b64 = base64::engine::general_purpose::STANDARD.encode(legacy_bytes);
            let legacy_digest = sha256_hex(legacy_bytes);

            let client_path = dir.join("client-store.json");
            let legacy_payload = json!({
                "schema_version": CURRENT_STORE_SCHEMA_VERSION,
                "prompt_drafts": {
                    "local:migrate-blob": {
                        "parts": ["legacy draft with intact attachment"],
                        "images": [{ "media_type": "image/png", "data_base64": legacy_b64 }]
                    }
                },
                "preferences": { "theme_id": "default" }
            });
            std::fs::write(
                &client_path,
                serde_json::to_vec_pretty(&legacy_payload).expect("serialize legacy client-store"),
            )
            .expect("write legacy client-store");

            let peer_lock =
                acquire_draft_lock(&dir.join(".drafts.lock")).expect("acquire peer lock");

            let (tx, rx) = std::sync::mpsc::channel();
            let loader_dir = dir.clone();
            let loader = std::thread::spawn(move || {
                let res = ClientStore::load(&loader_dir);
                let _ = tx.send(res);
            });

            assert!(
                rx.recv_timeout(std::time::Duration::from_millis(150)).is_err(),
                "ClientStore::load must wait on .drafts.lock before migrating legacy drafts"
            );

            let attachments_dir = dir.join("draft-attachments");
            std::fs::create_dir_all(&attachments_dir).expect("create attachments dir");
            let target_blob = attachments_dir.join(&legacy_digest);
            std::fs::write(&target_blob, b"corrupted-preexisting-blob")
                .expect("write corrupted blob");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&target_blob, std::fs::Permissions::from_mode(0o644))
                    .expect("set loose permissions on corrupted blob");
            }

            if plant_existing_record {
                let drafts_dir = dir.join("drafts");
                std::fs::create_dir_all(&drafts_dir).expect("create drafts dir");
                let record_path = drafts_dir.join(format!(
                    "{}-{}.json",
                    DraftNamespace::Prompt.file_prefix(),
                    sha256_hex("local:migrate-blob".as_bytes())
                ));
                let existing_record = DraftRecordFile {
                    schema_version: CURRENT_STORE_SCHEMA_VERSION,
                    namespace: DraftNamespace::Prompt.as_str().to_string(),
                    key: "local:migrate-blob".to_string(),
                    value: json!({
                        "parts": ["existing record pointing at corrupt blob"],
                        "images": [{ "media_type": "image/png", "blob_sha256": legacy_digest }]
                    }),
                };
                std::fs::write(
                    &record_path,
                    serde_json::to_vec_pretty(&existing_record)
                        .expect("serialize existing record"),
                )
                .expect("write existing record");
            }

            drop(peer_lock);

            let loaded = rx
                .recv_timeout(std::time::Duration::from_secs(5))
                .expect("loader must finish once .drafts.lock is released")
                .expect("migration should replace corrupted blob from intact legacy payload");
            loader.join().expect("join loader thread");

            if plant_existing_record {
                assert_eq!(loaded.recovery_warnings().len(), 1);
                assert_eq!(loaded.recovery_warnings()[0].affected_data, "draft_record");
            } else {
                assert!(loaded.recovery_warnings().is_empty());
            }

            // Blob on disk must now match the intact legacy payload and have 0600 permissions.
            let persisted_blob = std::fs::read(&target_blob).expect("read replaced blob");
            assert_eq!(persisted_blob, legacy_bytes);
            assert_eq!(sha256_hex(&persisted_blob), legacy_digest);
            #[cfg(unix)]
            assert_mode_0600(&target_blob);

            assert_eq!(
                loaded.snapshot().prompt_drafts["local:migrate-blob"]["images"][0]["data_base64"],
                legacy_b64
            );

            // Legacy source must be cleared only after intact persistence.
            let raw_client: Value = serde_json::from_slice(
                &std::fs::read(&client_path).expect("read rewritten client-store.json"),
            )
            .expect("parse rewritten client-store.json");
            assert!(raw_client.get("prompt_drafts").is_none());

            // Reloading from disk must hydrate cleanly without warnings.
            let reloaded = ClientStore::load(&dir).expect("reload after blob replacement");
            assert!(reloaded.recovery_warnings().is_empty());
            assert_eq!(
                reloaded.snapshot().prompt_drafts["local:migrate-blob"]["images"][0]["data_base64"],
                legacy_b64
            );

            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn dirty_buffer_recovery_put_get_list_delete_and_0600_atomic_write() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-dirty-buffer-crud-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let mut store = ClientStore::load(&dir).expect("load empty store");

        let key1 = "local:s1\0fs:src/app.ts".to_string();
        let snap1 = json!({
            "sessionKey": "local:s1",
            "paneId": "fs:src/app.ts",
            "relPath": "src/app.ts",
            "targetKey": "session:local:s1",
            "content": "export const x = 42;\n// {\"media_type\":\"image/png\",\"data_base64\":\"AAAA\"}",
            "baseSha256": "aaa111"
        });
        let key2 = "local:s1\0fs:README.md".to_string();
        let snap2 = json!({
            "sessionKey": "local:s1",
            "paneId": "fs:README.md",
            "relPath": "README.md",
            "content": "# Draft heading\n",
            "baseSha256": "bbb222"
        });

        store
            .put_entry(ClientStoreNamespace::DirtyBuffers, key1.clone(), Some(snap1.clone()))
            .expect("put dirty buffer 1");
        store
            .put_entry(ClientStoreNamespace::DirtyBuffers, key2.clone(), Some(snap2.clone()))
            .expect("put dirty buffer 2");
        store
            .put_entry(
                ClientStoreNamespace::CommentDrafts,
                "diff:[\"local:s1\",\"\",\"src/app.ts\",\"@\",\"new\",10,10]".to_string(),
                Some(json!({ "text": "check nullability" })),
            )
            .expect("put comment draft");

        assert_eq!(store.dirty_buffers().len(), 2);
        assert_eq!(store.get_dirty_buffer(&key1), Some(&snap1));
        assert_eq!(store.get_dirty_buffer(&key2), Some(&snap2));

        // Verify per-buffer atomic 0600 files exist with no .tmp- leftovers and no attachment blobs created.
        let drafts_dir = dir.join("drafts");
        let buf1_path = drafts_dir.join(format!("buffer-{}.json", sha256_hex(key1.as_bytes())));
        assert!(buf1_path.is_file(), "dirty buffer file must exist on disk");
        #[cfg(unix)]
        assert_mode_0600(&buf1_path);
        for entry in std::fs::read_dir(&drafts_dir).expect("read drafts dir") {
            let name = entry.expect("entry").file_name().to_string_lossy().into_owned();
            assert!(!name.contains(".tmp-"), "leftover temp file: {name}");
        }
        assert!(
            !dir.join("draft-attachments").exists(),
            "dirty buffers must not externalize attachment blobs"
        );

        // Reload from disk and verify list + get + comment_drafts.
        let mut reloaded = ClientStore::load(&dir).expect("reload store");
        assert!(reloaded.recovery_warnings().is_empty());
        assert_eq!(reloaded.dirty_buffers().len(), 2);
        assert_eq!(reloaded.get_dirty_buffer(&key1), Some(&snap1));
        assert_eq!(reloaded.get_dirty_buffer(&key2), Some(&snap2));
        assert_eq!(
            reloaded.snapshot().comment_drafts
                ["diff:[\"local:s1\",\"\",\"src/app.ts\",\"@\",\"new\",10,10]"]["text"],
            "check nullability"
        );

        // Delete key1 and verify file removal persists across reload.
        reloaded
            .put_entry(ClientStoreNamespace::DirtyBuffers, key1.clone(), None)
            .expect("delete dirty buffer 1");
        assert!(!buf1_path.exists(), "deleted dirty buffer file must be removed");
        assert_eq!(reloaded.get_dirty_buffer(&key1), None);
        assert_eq!(reloaded.dirty_buffers().len(), 1);

        let reloaded2 = ClientStore::load(&dir).expect("reload after delete");
        assert_eq!(reloaded2.dirty_buffers().len(), 1);
        assert_eq!(reloaded2.get_dirty_buffer(&key2), Some(&snap2));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dirty_buffer_recovery_quarantines_corrupt_record_with_0600_and_warning() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-dirty-buffer-corrupt-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let mut store = ClientStore::load(&dir).expect("load empty store");

        let valid_key = "local:s1\0fs:valid.ts".to_string();
        let valid_snap = json!({
            "sessionKey": "local:s1",
            "paneId": "fs:valid.ts",
            "relPath": "valid.ts",
            "content": "const ok = true;",
            "baseSha256": "sha-valid"
        });
        store
            .put_entry(
                ClientStoreNamespace::DirtyBuffers,
                valid_key.clone(),
                Some(valid_snap.clone()),
            )
            .expect("put valid dirty buffer");

        let corrupt_path = dir.join("drafts").join("buffer-corrupt0000.json");
        std::fs::write(&corrupt_path, b"{ truncated json").expect("write corrupt buffer");

        let reloaded = ClientStore::load(&dir).expect("reload with corrupt dirty buffer");
        assert_eq!(reloaded.get_dirty_buffer(&valid_key), Some(&valid_snap));
        assert_eq!(reloaded.recovery_warnings().len(), 1);
        assert_eq!(reloaded.recovery_warnings()[0].affected_data, "dirty_buffer");
        assert!(!corrupt_path.exists(), "corrupt file must be quarantined");
        let quarantine_path = PathBuf::from(&reloaded.recovery_warnings()[0].quarantine_path);
        assert!(quarantine_path.is_file(), "quarantine file must exist");
        #[cfg(unix)]
        assert_mode_0600(&quarantine_path);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dirty_buffer_structurally_corrupt_payload_is_quarantined_and_rejected_on_put() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-dirty-buffer-bad-schema-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let mut store = ClientStore::load(&dir).expect("load empty store");

        let valid_key = "local:s1\0fs:valid.ts".to_string();
        let valid_snap = json!({
            "sessionKey": "local:s1",
            "paneId": "fs:valid.ts",
            "relPath": "valid.ts",
            "content": "const ok = true;",
            "baseSha256": "sha-valid"
        });
        store
            .put_entry(
                ClientStoreNamespace::DirtyBuffers,
                valid_key.clone(),
                Some(valid_snap.clone()),
            )
            .expect("put valid dirty buffer");

        // put_entry must reject structurally invalid dirty buffer payloads.
        let bad_key = "local:s1\0fs:broken.ts".to_string();
        assert!(
            store
                .put_entry(
                    ClientStoreNamespace::DirtyBuffers,
                    bad_key.clone(),
                    Some(json!({
                        "sessionKey": "local:s1",
                        "paneId": "fs:broken.ts",
                        "relPath": "broken.ts",
                        "baseSha256": "sha-broken"
                        // missing required "content"
                    })),
                )
                .is_err(),
            "put_entry must reject dirty buffer missing content"
        );
        assert!(
            store
                .put_entry(
                    ClientStoreNamespace::DirtyBuffers,
                    bad_key.clone(),
                    Some(json!({
                        "sessionKey": "local:s1",
                        "paneId": "fs:broken.ts",
                        "relPath": "broken.ts",
                        "targetKey": 42,
                        "content": "oops",
                        "baseSha256": "sha-broken"
                    })),
                )
                .is_err(),
            "put_entry must reject dirty buffer with non-string targetKey"
        );

        // Write a valid envelope with a structurally corrupt payload directly to disk.
        let corrupt_path = dir
            .join("drafts")
            .join(format!("buffer-{}.json", sha256_hex(bad_key.as_bytes())));
        let corrupt_envelope = json!({
            "schema_version": CURRENT_STORE_SCHEMA_VERSION,
            "namespace": "dirty_buffers",
            "key": bad_key,
            "value": {
                "sessionKey": "local:s1",
                "paneId": "fs:broken.ts",
                "relPath": "broken.ts",
                "content": 12345,
                "baseSha256": "sha-broken"
            }
        });
        std::fs::write(
            &corrupt_path,
            serde_json::to_vec_pretty(&corrupt_envelope).expect("serialize envelope"),
        )
        .expect("write corrupt dirty buffer envelope");

        let reloaded = ClientStore::load(&dir).expect("reload store");
        assert_eq!(reloaded.dirty_buffers().len(), 1);
        assert_eq!(reloaded.get_dirty_buffer(&valid_key), Some(&valid_snap));
        assert_eq!(reloaded.get_dirty_buffer(&bad_key), None);
        assert_eq!(reloaded.recovery_warnings().len(), 1);
        assert_eq!(reloaded.recovery_warnings()[0].affected_data, "dirty_buffer");
        assert!(!corrupt_path.exists(), "corrupt file must be quarantined");
        let quarantine_path = PathBuf::from(&reloaded.recovery_warnings()[0].quarantine_path);
        assert!(quarantine_path.is_file(), "quarantine file must exist");
        #[cfg(unix)]
        assert_mode_0600(&quarantine_path);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dirty_buffer_identity_mismatch_is_quarantined_and_rejected_on_put() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-dirty-buffer-mismatch-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let mut store = ClientStore::load(&dir).expect("load empty store");

        let record_key = "local:s1\0fs:file-a.ts".to_string();
        let mismatched_payload = json!({
            "sessionKey": "local:s2",
            "paneId": "fs:file-b.ts",
            "relPath": "file-b.ts",
            "content": "wrong session edits",
            "baseSha256": "sha-b"
        });

        assert!(
            store
                .put_entry(
                    ClientStoreNamespace::DirtyBuffers,
                    record_key.clone(),
                    Some(mismatched_payload.clone()),
                )
                .is_err(),
            "put_entry must reject dirty buffer whose payload identity mismatches record key"
        );

        let drafts_dir = dir.join("drafts");
        std::fs::create_dir_all(&drafts_dir).expect("create drafts dir");
        let mismatch_path = drafts_dir.join(format!(
            "buffer-{}.json",
            sha256_hex(record_key.as_bytes())
        ));
        let envelope = json!({
            "schema_version": CURRENT_STORE_SCHEMA_VERSION,
            "namespace": "dirty_buffers",
            "key": record_key,
            "value": mismatched_payload
        });
        std::fs::write(
            &mismatch_path,
            serde_json::to_vec_pretty(&envelope).expect("serialize envelope"),
        )
        .expect("write mismatched dirty buffer");

        let reloaded = ClientStore::load(&dir).expect("reload store");
        assert!(reloaded.dirty_buffers().is_empty());
        assert_eq!(reloaded.recovery_warnings().len(), 1);
        assert_eq!(reloaded.recovery_warnings()[0].affected_data, "dirty_buffer");
        assert!(!mismatch_path.exists(), "mismatched file must be quarantined");
        let quarantine_path = PathBuf::from(&reloaded.recovery_warnings()[0].quarantine_path);
        assert!(quarantine_path.is_file(), "quarantine file must exist");
        #[cfg(unix)]
        assert_mode_0600(&quarantine_path);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn comment_draft_structurally_corrupt_payload_is_quarantined_and_rejected_on_put() {
        let dir = std::env::temp_dir().join(format!(
            "pt-store-comment-draft-corrupt-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let mut store = ClientStore::load(&dir).expect("load empty store");

        let valid_key = "diff:[\"local:s1\",\"\",\"src/app.ts\",\"@\",\"new\",10,10]".to_string();
        let valid_val = json!({ "text": "keep this comment" });
        store
            .put_entry(
                ClientStoreNamespace::CommentDrafts,
                valid_key.clone(),
                Some(valid_val.clone()),
            )
            .expect("put valid comment draft");

        let bad_key = "diff:[\"local:s1\",\"\",\"src/bad.ts\",\"@\",\"new\",20,20]".to_string();
        for invalid in [
            json!("bare string"),
            json!({}),
            json!({ "text": "" }),
            json!({ "text": 42 }),
            json!([]),
        ] {
            assert!(
                store
                    .put_entry(
                        ClientStoreNamespace::CommentDrafts,
                        bad_key.clone(),
                        Some(invalid),
                    )
                    .is_err(),
                "put_entry must reject structurally invalid comment draft"
            );
        }

        // Write a valid envelope with a structurally corrupt comment draft payload to disk.
        let corrupt_path = dir
            .join("drafts")
            .join(format!("comment-{}.json", sha256_hex(bad_key.as_bytes())));
        let corrupt_envelope = json!({
            "schema_version": CURRENT_STORE_SCHEMA_VERSION,
            "namespace": "comment_drafts",
            "key": bad_key,
            "value": { "text": 999 }
        });
        std::fs::write(
            &corrupt_path,
            serde_json::to_vec_pretty(&corrupt_envelope).expect("serialize envelope"),
        )
        .expect("write corrupt comment draft");

        let reloaded = ClientStore::load(&dir).expect("reload store");
        let snapshot = reloaded.snapshot();
        assert_eq!(snapshot.comment_drafts.len(), 1);
        assert_eq!(snapshot.comment_drafts.get(&valid_key), Some(&valid_val));
        assert_eq!(snapshot.comment_drafts.get(&bad_key), None);
        assert_eq!(reloaded.recovery_warnings().len(), 1);
        assert_eq!(reloaded.recovery_warnings()[0].affected_data, "draft_record");
        assert!(!corrupt_path.exists(), "corrupt comment draft must be quarantined");
        let quarantine_path = PathBuf::from(&reloaded.recovery_warnings()[0].quarantine_path);
        assert!(quarantine_path.is_file(), "quarantine file must exist");
        #[cfg(unix)]
        assert_mode_0600(&quarantine_path);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn materialize_bundled_skills_writes_artifact_embed_and_cleans_legacy_dir() {
        let dir = std::env::temp_dir().join(format!(
            "polytome-bundled-skills-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let legacy_dir = dir.join("bundled-skills/polytome-embed");
        std::fs::create_dir_all(&legacy_dir).expect("create legacy skill dir");
        std::fs::write(legacy_dir.join("SKILL.md"), "legacy").expect("write legacy skill");

        let bundled_dir = materialize_bundled_skills(&dir).expect("materialize bundled skills");
        assert_eq!(bundled_dir, dir.join("bundled-skills"));
        let expected_path = bundled_dir.join("polytome:artifact-embed/SKILL.md");
        let source = include_bytes!("../assets/skills/artifact-embed/SKILL.md");
        assert_eq!(
            std::fs::read(&expected_path).expect("read materialized skill"),
            source
        );
        assert!(
            !legacy_dir.exists(),
            "legacy bundled-skills/polytome-embed directory must be removed"
        );

        // Running again when legacy dir is already absent succeeds cleanly.
        materialize_bundled_skills(&dir).expect("re-materialize bundled skills");
        assert_eq!(
            std::fs::read(&expected_path).expect("read re-materialized skill"),
            source
        );

        // Stale materialized content is overwritten on the next materialization.
        std::fs::write(&expected_path, "stale skill content").expect("write stale skill");
        materialize_bundled_skills(&dir).expect("refresh stale bundled skills");
        assert_eq!(
            std::fs::read(&expected_path).expect("read refreshed skill"),
            source
        );

        // Guard must only suppress embeds when harness_type is explicitly a non-Polytome client,
        // so empty/unset harness_type still renders the Polytome embed instructions.
        let skill_text = std::str::from_utf8(source).expect("skill is valid utf-8");
        assert!(
            skill_text.contains("{% if harness_type and harness_type != \"polytome\" %}"),
            "artifact-embed skill must only suppress embeds for explicit non-Polytome clients"
        );
        assert!(
            !skill_text.contains("{% if harness_type == \"polytome\" %}"),
            "artifact-embed skill must not reject empty/unset harness_type"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_store_retries_save_after_transient_failure_on_identical_poll() {
        let dir = std::env::temp_dir().join(format!(
            "polytome-read-store-retry-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp state dir");
        let mut warnings = Vec::new();
        let mut store = ReadStore::load(&dir, &mut warnings).expect("load empty ReadStore");
        assert!(warnings.is_empty());
        assert!(!store.is_dirty());

        // Block atomic rename onto session-read-state.json by placing a directory at the target path.
        let target_path = dir.join("session-read-state.json");
        std::fs::create_dir(&target_path).expect("create blocking directory at target path");

        let mut first_poll = SessionActivitySummary {
            last_outcome: Some(("turn-1".to_string(), pt_bridge::TurnResult::Completed)),
            ..Default::default()
        };
        let err = store
            .observe("local:s1", &mut first_poll)
            .expect_err("transient save failure must return an error");
        assert!(
            !err.to_string().is_empty(),
            "returned error should describe the failure"
        );
        assert!(store.is_dirty(), "ReadStore must stay dirty after save failure");
        assert!(
            store.last_save_error().is_some(),
            "ReadStore must record last save error"
        );
        assert_eq!(first_poll.read_state, pt_bridge::ReadState::Completion);
        assert_eq!(first_poll.last_completed_turn_id.as_deref(), Some("turn-1"));

        // Storage recovers: remove the blocking directory.
        std::fs::remove_dir(&target_path).expect("remove blocking directory");

        // Subsequent identical poll (same outcome, deduplicated by SessionReadState::observe)
        // must retry persisting the dirty ReadStore to disk.
        let mut identical_poll = SessionActivitySummary {
            last_outcome: Some(("turn-1".to_string(), pt_bridge::TurnResult::Completed)),
            ..Default::default()
        };
        store
            .observe("local:s1", &mut identical_poll)
            .expect("retry save after storage recovery must succeed");
        assert!(!store.is_dirty(), "ReadStore dirty flag must clear on successful save");
        assert!(
            store.last_save_error().is_none(),
            "ReadStore last save error must clear on successful save"
        );

        // Reload from disk and verify the persisted record survived restart.
        let mut reload_warnings = Vec::new();
        let reloaded = ReadStore::load(&dir, &mut reload_warnings).expect("reload ReadStore");
        assert!(reload_warnings.is_empty());
        let mut projected = SessionActivitySummary::default();
        reloaded.project("local:s1", &mut projected);
        assert_eq!(projected.read_state, pt_bridge::ReadState::Completion);
        assert!(projected.unread_completion);
        assert_eq!(projected.last_completed_turn_id.as_deref(), Some("turn-1"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}

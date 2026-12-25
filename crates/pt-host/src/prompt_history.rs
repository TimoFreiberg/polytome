//! Shared upstream Polytoken (`v0.10.4`+) per-project prompt history store.
//!
//! Layout & wire format (matching `polytoken-cli/src/tui/prompt_history.rs`):
//! - Base directory: `<config_dir>/prompt_history/`
//! - Per-project directory: `<base_dir>/<project_dir_key>/`
//! - Prompt file: `prompt_prompt.txt` (newline-delimited JSON objects of [`PromptHistoryRecordV2`])
//!
//! Durability & safety invariants:
//! - Writes acquire an exclusive advisory lock on a sibling `.prompt_prompt.txt.lock` file,
//!   re-read the current file, merge the new entry, write a sibling temporary file in the same
//!   directory, sync it, set `0o600` permissions on Unix, and atomically `fs::rename` into place.
//! - **Fail-closed:** if an existing `prompt_prompt.txt` contains invalid UTF-8, invalid JSON, or
//!   unknown fields, both `read` and `append` refuse to overwrite it and return `read_only: true`
//!   with an inspectable `notice`, leaving the on-disk bytes untouched.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use pt_bridge::{AppendPromptHistoryResponse, PromptHistoryResponse, RpcError};
pub use pt_wire::prompt_history::{
    project_history_key, PromptHistoryKind, PromptHistoryRecordV2, PROMPT_HISTORY_DIR_NAME,
    PROMPT_HISTORY_FILE_NAME,
};
use serde_json::json;
use uuid::Uuid;

const PROMPT_HISTORY_LOCK_NAME: &str = ".prompt_prompt.txt.lock";
const PROMPT_HISTORY_DEDUP_NAME: &str = ".prompt_prompt.txt.dedup";
const MAX_DEDUP_ENTRY_IDS: usize = 256;
const MAX_PENDING_PROMPTS_PER_PROJECT: usize = 256;
const MAX_CONCURRENT_HISTORY_WORKERS: usize = 8;

/// Default maximum persisted prompt history entries per kind (matches upstream `tui.history.max_entries`).
pub const DEFAULT_MAX_PROMPT_HISTORY_ENTRIES: usize = 1_000;

/// Conservative JSON envelope overhead reserved for `ControlResponse::PromptHistoryRead`
/// (`{"op":"prompt_history_read","entries":[...],"read_only":false}`).
const PROMPT_HISTORY_WIRE_ENVELOPE_OVERHEAD: usize = 256;

/// Upper cap on bytes read from the tail of an oversized prompt history file in a single bounded read.
const MAX_BOUNDED_HISTORY_READ_WINDOW: usize = 32 * 1024 * 1024;

#[derive(Debug, Default)]
struct ProjectWriteQueue {
    entries: VecDeque<(PathBuf, String)>,
    in_flight: bool,
    queued_ready: bool,
}

#[derive(Debug, Default)]
struct HistoryWriteScheduler {
    projects: HashMap<String, ProjectWriteQueue>,
    ready: VecDeque<String>,
    active_workers: usize,
}

impl HistoryWriteScheduler {
    #[cfg(test)]
    fn has_pending_work(&self) -> bool {
        !self.projects.is_empty() || self.active_workers > 0
    }
}

#[derive(Debug, Clone)]
pub struct PromptHistoryStore {
    base_dir: Option<PathBuf>,
    max_entries: usize,
    pending: Arc<Mutex<HistoryWriteScheduler>>,
}

impl PromptHistoryStore {
    pub fn new(base_dir: Option<PathBuf>) -> Self {
        Self {
            base_dir,
            pending: Arc::default(),
            max_entries: DEFAULT_MAX_PROMPT_HISTORY_ENTRIES,
        }
    }

    pub fn with_max_entries(mut self, max_entries: usize) -> Self {
        self.max_entries = max_entries;
        self
    }

    pub fn from_core_dirs(
        polytoken_data_dir_override: Option<&Path>,
        polytoken_config_dir: Option<&Path>,
    ) -> Self {
        Self::new(resolve_prompt_history_base_dir(
            polytoken_data_dir_override,
            polytoken_config_dir,
        ))
    }

    pub fn base_dir(&self) -> Option<&Path> {
        self.base_dir.as_deref()
    }

    /// Resolve the canonical per-project `prompt_prompt.txt` path.
    pub fn history_file_path(&self, project_path: &Path) -> Option<PathBuf> {
        let base = self.base_dir.as_ref()?;
        let normalized = canonicalize_if_exists(project_path);
        let key = project_history_key(&normalized);
        Some(base.join(key).join(PROMPT_HISTORY_FILE_NAME))
    }

    fn readable_history_file_path(&self, project_path: &Path) -> Option<PathBuf> {
        let base = self.base_dir.as_ref()?;
        let canonical = canonicalize_if_exists(project_path);
        let canonical_file = base
            .join(project_history_key(&canonical))
            .join(PROMPT_HISTORY_FILE_NAME);
        if canonical_file.exists() || canonical == project_path {
            return Some(canonical_file);
        }
        let raw_file = base
            .join(project_history_key(project_path))
            .join(PROMPT_HISTORY_FILE_NAME);
        if raw_file.exists() {
            Some(raw_file)
        } else {
            Some(canonical_file)
        }
    }

    /// Read shared per-project prompt history (oldest -> newest).
    /// Fail-closed: unparseable files return `read_only: true` with an inspectable `notice`.
    pub fn read(&self, project_path: &Path) -> PromptHistoryResponse {
        let Some(file_path) = self.readable_history_file_path(project_path) else {
            return PromptHistoryResponse {
                entries: Vec::new(),
                read_only: true,
                notice: Some("Prompt history directory is unavailable.".to_string()),
            };
        };
        match read_and_parse_v2(&file_path) {
            ReadOutcome::Missing => PromptHistoryResponse {
                entries: Vec::new(),
                read_only: false,
                notice: None,
            },
            ReadOutcome::Parsed(records) => PromptHistoryResponse {
                entries: extract_prompt_entries(records),
                read_only: false,
                notice: None,
            },
            ReadOutcome::Unparseable(reason) => PromptHistoryResponse {
                entries: Vec::new(),
                read_only: true,
                notice: Some(read_only_notice(&file_path, &reason)),
            },
        }
    }

    /// Read the newest prompt history entries that fit within `max_json_bytes` (including
    /// JSON string escaping and wire envelope overhead), bounding file reads cleanly without
    /// modifying or corrupting oversized files on disk.
    pub fn read_newest_bounded(
        &self,
        project_path: &Path,
        max_json_bytes: usize,
    ) -> PromptHistoryResponse {
        let Some(file_path) = self.readable_history_file_path(project_path) else {
            return PromptHistoryResponse {
                entries: Vec::new(),
                read_only: true,
                notice: Some("Prompt history directory is unavailable.".to_string()),
            };
        };
        let read_window = max_json_bytes
            .saturating_mul(4)
            .clamp(4 * 1024, MAX_BOUNDED_HISTORY_READ_WINDOW);
        match read_and_parse_v2_bounded(&file_path, read_window) {
            ReadOutcome::Missing => PromptHistoryResponse {
                entries: Vec::new(),
                read_only: false,
                notice: None,
            },
            ReadOutcome::Parsed(records) => {
                let all_entries = extract_prompt_entries(records);
                let entries = select_newest_entries_within_budget(all_entries, max_json_bytes);
                PromptHistoryResponse {
                    entries,
                    read_only: false,
                    notice: None,
                }
            }
            ReadOutcome::Unparseable(reason) => PromptHistoryResponse {
                entries: Vec::new(),
                read_only: true,
                notice: Some(read_only_notice(&file_path, &reason)),
            },
        }
    }

    /// Serialize accepted prompt writes per project across a bounded pool of
    /// blocking workers so a stalled lock in one project cannot block or drop
    /// prompts for other projects. Never hold the scheduler mutex across
    /// filesystem access or wait for space in a queue.
    pub fn record_accepted(&self, project: PathBuf, text: String) {
        let key = project_history_key(&project);
        let should_spawn = {
            let mut scheduler = self.pending.lock().expect("history queue");
            let mut become_ready = false;
            {
                let queue = scheduler.projects.entry(key.clone()).or_default();
                if queue.entries.len() >= MAX_PENDING_PROMPTS_PER_PROJECT {
                    eprintln!(
                        "warning: prompt history queue full for project {key}, skipping accepted prompt"
                    );
                    return;
                }
                queue.entries.push_back((project, text));
                if !queue.in_flight && !queue.queued_ready {
                    queue.queued_ready = true;
                    become_ready = true;
                }
            }
            if become_ready {
                scheduler.ready.push_back(key);
            }
            if scheduler.active_workers < MAX_CONCURRENT_HISTORY_WORKERS
                && !scheduler.ready.is_empty()
            {
                scheduler.active_workers += 1;
                true
            } else {
                false
            }
        };

        if should_spawn {
            let store = self.clone();
            tokio::task::spawn_blocking(move || store.run_history_worker());
        }
    }

    fn run_history_worker(&self) {
        struct WorkerGuard<'a> {
            pending: &'a Mutex<HistoryWriteScheduler>,
            in_flight_key: Option<String>,
            decremented: bool,
        }
        impl Drop for WorkerGuard<'_> {
            fn drop(&mut self) {
                if self.decremented && self.in_flight_key.is_none() {
                    return;
                }
                let mut scheduler = self.pending.lock().expect("history queue");
                if let Some(key) = self.in_flight_key.take() {
                    let requeue = if let Some(queue) = scheduler.projects.get_mut(&key) {
                        queue.in_flight = false;
                        if queue.entries.is_empty() {
                            scheduler.projects.remove(&key);
                            false
                        } else if !queue.queued_ready {
                            queue.queued_ready = true;
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    };
                    if requeue {
                        scheduler.ready.push_back(key);
                    }
                }
                if !self.decremented {
                    scheduler.active_workers = scheduler.active_workers.saturating_sub(1);
                    self.decremented = true;
                }
            }
        }

        let mut guard = WorkerGuard {
            pending: &self.pending,
            in_flight_key: None,
            decremented: false,
        };

        loop {
            let next = {
                let mut scheduler = self.pending.lock().expect("history queue");
                let picked = Self::pop_next_ready_locked(&mut scheduler);
                if picked.is_none() {
                    // Release our worker slot atomically with observing the empty queue so
                    // concurrent `record_accepted` calls cannot observe all slots occupied
                    // and skip spawning a replacement worker.
                    scheduler.active_workers = scheduler.active_workers.saturating_sub(1);
                    guard.decremented = true;
                }
                picked
            };

            let Some((key, project, text)) = next else {
                return;
            };
            guard.in_flight_key = Some(key.clone());

            let warning = match self.append(&project, &text) {
                Ok(response) => response.notice,
                Err(error) => Some(error.message),
            };
            if let Some(message) = warning {
                eprintln!(
                    "warning: could not record accepted prompt in history for {}: {message}",
                    project.display()
                );
            }

            {
                let mut scheduler = self.pending.lock().expect("history queue");
                guard.in_flight_key = None;
                let requeue = if let Some(queue) = scheduler.projects.get_mut(&key) {
                    queue.in_flight = false;
                    if queue.entries.is_empty() {
                        scheduler.projects.remove(&key);
                        false
                    } else if !queue.queued_ready {
                        queue.queued_ready = true;
                        true
                    } else {
                        false
                    }
                } else {
                    false
                };
                if requeue {
                    scheduler.ready.push_back(key);
                }
            }
        }
    }

    fn pop_next_ready_locked(
        scheduler: &mut HistoryWriteScheduler,
    ) -> Option<(String, PathBuf, String)> {
        while let Some(key) = scheduler.ready.pop_front() {
            let mut remove_empty = false;
            if let Some(queue) = scheduler.projects.get_mut(&key) {
                queue.queued_ready = false;
                if !queue.in_flight {
                    if let Some((project, text)) = queue.entries.pop_front() {
                        queue.in_flight = true;
                        return Some((key, project, text));
                    } else {
                        remove_empty = true;
                    }
                }
            }
            if remove_empty {
                scheduler.projects.remove(&key);
            }
        }
        None
    }

    /// Append a prompt entry using lock + re-read + merge + atomic sibling temp-file rename.
    /// Blank prompts and consecutive duplicates are ignored.
    /// Fail-closed: if the existing file is unparseable, refuses to overwrite and returns `read_only: true`.
    pub fn append(&self, project_path: &Path, text: &str) -> Result<AppendPromptHistoryResponse, RpcError> {
        self.append_with_entry_id(project_path, text, None)
    }

    /// Idempotent variant of [`Self::append`] that deduplicates retries carrying the same
    /// non-empty `entry_id` (persisted in a sibling dotfile under the same advisory lock so
    /// upstream `prompt_prompt.txt` stays byte-for-byte compatible with Polytoken TUI and
    /// deduplication survives helper reconnects / process restarts).
    pub fn append_with_entry_id(
        &self,
        project_path: &Path,
        text: &str,
        entry_id: Option<&str>,
    ) -> Result<AppendPromptHistoryResponse, RpcError> {
        if text.trim().is_empty() {
            return Ok(AppendPromptHistoryResponse {
                appended: false,
                read_only: false,
                notice: None,
            });
        }
        let Some(file_path) = self.history_file_path(project_path) else {
            return Ok(AppendPromptHistoryResponse {
                appended: false,
                read_only: true,
                notice: Some("Prompt history directory is unavailable.".to_string()),
            });
        };
        let Some(parent) = file_path.parent() else {
            return Err(RpcError {
                code: "io_error".to_string(),
                message: "prompt history path has no parent directory".to_string(),
                http_status: None,
                retryable: Some(false),
                raw: None,
            });
        };
        fs::create_dir_all(parent).map_err(|err| io_rpc_error("create prompt history dir", err))?;

        let lock_path = parent.join(PROMPT_HISTORY_LOCK_NAME);
        let lock_file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(&lock_path)
            .map_err(|err| io_rpc_error("open prompt history lock", err))?;
        lock_file
            .lock()
            .map_err(|err| io_rpc_error("lock prompt history", err))?;

        let entry_id = entry_id.map(str::trim).filter(|id| !id.is_empty());
        let dedup_path = parent.join(PROMPT_HISTORY_DEDUP_NAME);
        let mut dedup_ids = if entry_id.is_some() {
            read_dedup_ids(&dedup_path)
        } else {
            Vec::new()
        };
        if let Some(id) = entry_id {
            if dedup_ids.iter().any(|existing| existing == id) {
                return Ok(AppendPromptHistoryResponse {
                    appended: false,
                    read_only: false,
                    notice: None,
                });
            }
        }

        let mut records = match read_and_parse_v2(&file_path) {
            ReadOutcome::Missing => Vec::new(),
            ReadOutcome::Parsed(existing) => existing,
            ReadOutcome::Unparseable(reason) => {
                return Ok(AppendPromptHistoryResponse {
                    appended: false,
                    read_only: true,
                    notice: Some(read_only_notice(&file_path, &reason)),
                });
            }
        };

        if records
            .last()
            .is_some_and(|last| last.kind == PromptHistoryKind::Prompt && last.text == text)
        {
            if let Some(id) = entry_id {
                let _ = record_dedup_id(parent, &dedup_path, &mut dedup_ids, id);
            }
            return Ok(AppendPromptHistoryResponse {
                appended: false,
                read_only: false,
                notice: None,
            });
        }

        let next_seq = records
            .iter()
            .map(|r| r.seq)
            .max()
            .map_or(0, |s| s.saturating_add(1));
        records.push(PromptHistoryRecordV2 {
            text: text.to_string(),
            kind: PromptHistoryKind::Prompt,
            command_shared: None,
            seq: next_seq,
        });
        trim_records_per_kind(&mut records, self.max_entries);

        let payload = serialize_v2_records(&records)?;
        atomic_write_sibling(parent, &file_path, &payload)?;

        if let Some(id) = entry_id {
            let _ = record_dedup_id(parent, &dedup_path, &mut dedup_ids, id);
        }

        Ok(AppendPromptHistoryResponse {
            appended: true,
            read_only: false,
            notice: None,
        })
    }
}

/// Trim persisted history records per [`PromptHistoryKind`] to at most `max_entries` newest
/// records, preserving chronological order.
fn trim_records_per_kind(records: &mut Vec<PromptHistoryRecordV2>, max_entries: usize) {
    if max_entries == 0 {
        records.clear();
        return;
    }
    let mut prompt_count = 0usize;
    let mut command_count = 0usize;
    let mut slash_count = 0usize;
    let mut keep = vec![false; records.len()];
    for (idx, rec) in records.iter().enumerate().rev() {
        let count = match rec.kind {
            PromptHistoryKind::Prompt => &mut prompt_count,
            PromptHistoryKind::Command => &mut command_count,
            PromptHistoryKind::Slash => &mut slash_count,
        };
        if *count < max_entries {
            *count += 1;
            keep[idx] = true;
        }
    }
    let mut keep_iter = keep.into_iter();
    records.retain(|_| keep_iter.next().unwrap_or(false));
}

/// Resolve `<config_dir>/prompt_history` while keeping isolated test/headless runs strictly
/// separated from the operator's `~/.config/polytoken`.
///
/// Precedence (matching `pt_fleet::resolve_polytoken_config_root_with_env` and §4.1):
/// 1. Explicit `polytoken_config_dir` override when `Some`.
/// 2. When `polytoken_data_dir_override` is `Some` (isolated test/headless run) without an
///    explicit `polytoken_config_dir`, use the isolated sibling `<data_dir>/../config/prompt_history`
///    and never read ambient operator config env vars.
/// 3. Otherwise delegate to [`pt_fleet::resolve_polytoken_config_root_with_env`] with the full
///    ambient env (including `POLYTOKEN_DATA_DIR` / `POLYTOKEN_DATA_PATH` isolation, then
///    `POLYTOKEN_CONFIG_PATH` literally -> `XDG_CONFIG_HOME/polytoken` -> `HOME/.config/polytoken`),
///    and never consult `themes.rs`'s separate `POLYTOKEN_CONFIG_DIR`.
pub fn resolve_prompt_history_base_dir(
    polytoken_data_dir_override: Option<&Path>,
    polytoken_config_dir: Option<&Path>,
) -> Option<PathBuf> {
    if polytoken_data_dir_override.is_some() || polytoken_config_dir.is_some() {
        return resolve_prompt_history_base_dir_with_env(
            polytoken_data_dir_override,
            polytoken_config_dir,
            &pt_fleet::AmbientConfigEnv::default(),
        );
    }
    resolve_prompt_history_base_dir_with_env(
        None,
        None,
        &pt_fleet::AmbientConfigEnv::from_process(),
    )
}

fn resolve_prompt_history_base_dir_with_env(
    polytoken_data_dir_override: Option<&Path>,
    polytoken_config_dir: Option<&Path>,
    ambient: &pt_fleet::AmbientConfigEnv,
) -> Option<PathBuf> {
    if let Some(cfg) = polytoken_config_dir.filter(|p| !p.as_os_str().is_empty()) {
        return Some(cfg.join(PROMPT_HISTORY_DIR_NAME));
    }
    if let Some(data_dir) = polytoken_data_dir_override {
        let isolated_cfg = data_dir
            .parent()
            .map(|p| p.join("config"))
            .unwrap_or_else(|| data_dir.join("config"));
        return Some(isolated_cfg.join(PROMPT_HISTORY_DIR_NAME));
    }

    pt_fleet::resolve_polytoken_config_root_with_env(None, None, ambient)
        .map(|resolved| resolved.config_dir.join(PROMPT_HISTORY_DIR_NAME))
}

/// Validate that a prompt history request targets the local host.
pub fn ensure_local_host(host_id: Option<&str>) -> Result<(), RpcError> {
    let host = host_id.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("local");
    if host != "local" {
        return Err(RpcError {
            code: "unsupported_remote".to_string(),
            message: format!("Prompt history is not available over SSH yet ({host})"),
            http_status: None,
            retryable: Some(false),
            raw: Some(json!({ "host_id": host })),
        });
    }
    Ok(())
}

/// Sanitize a project directory path into Polytoken's per-project history directory key.
///
/// Delegates to [`pt_wire::prompt_history::project_history_key`] for exact upstream parity.
pub fn project_dir_key(project_path: &Path) -> String {
    project_history_key(project_path)
}

fn read_only_notice(file_path: &Path, reason: &str) -> String {
    let file_name = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(PROMPT_HISTORY_FILE_NAME);
    format!("{file_name} is read-only ({reason}).")
}

fn canonicalize_if_exists(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

enum ReadOutcome {
    Missing,
    Parsed(Vec<PromptHistoryRecordV2>),
    Unparseable(String),
}

fn extract_prompt_entries(records: Vec<PromptHistoryRecordV2>) -> Vec<String> {
    let mut entries: Vec<String> = Vec::with_capacity(records.len());
    for rec in records {
        if rec.kind != PromptHistoryKind::Prompt {
            continue;
        }
        if rec.text.trim().is_empty() {
            continue;
        }
        if entries.last().map(String::as_str) != Some(rec.text.as_str()) {
            entries.push(rec.text);
        }
    }
    entries
}

struct JsonByteCounter(usize);

impl Write for JsonByteCounter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.saturating_add(buf.len());
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn json_string_byte_len(s: &str) -> usize {
    let mut counter = JsonByteCounter(0);
    let _ = serde_json::to_writer(&mut counter, s);
    counter.0
}

fn select_newest_entries_within_budget(
    entries: Vec<String>,
    max_json_bytes: usize,
) -> Vec<String> {
    let entries_budget = max_json_bytes.saturating_sub(PROMPT_HISTORY_WIRE_ENVELOPE_OVERHEAD);
    if entries_budget == 0 {
        return Vec::new();
    }
    let mut selected = Vec::new();
    let mut used_bytes = 0usize;
    for entry in entries.into_iter().rev() {
        let item_bytes = json_string_byte_len(&entry);
        let sep_bytes: usize = if selected.is_empty() { 0 } else { 1 };
        let needed = sep_bytes.saturating_add(item_bytes);
        if used_bytes.saturating_add(needed) > entries_budget {
            break;
        }
        used_bytes = used_bytes.saturating_add(needed);
        selected.push(entry);
    }
    selected.reverse();
    selected
}

fn read_and_parse_v2(path: &Path) -> ReadOutcome {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(err) if err.kind() == ErrorKind::NotFound => return ReadOutcome::Missing,
        Err(err) => return ReadOutcome::Unparseable(format!("read failed: {err}")),
    };
    let text = match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(err) => return ReadOutcome::Unparseable(format!("invalid UTF-8: {err}")),
    };
    match parse_v2_file(&text) {
        Ok(records) => ReadOutcome::Parsed(records),
        Err(reason) => ReadOutcome::Unparseable(reason),
    }
}

fn read_and_parse_v2_bounded(path: &Path, max_read_bytes: usize) -> ReadOutcome {
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(err) if err.kind() == ErrorKind::NotFound => return ReadOutcome::Missing,
        Err(err) => return ReadOutcome::Unparseable(format!("read failed: {err}")),
    };
    let file_len = match file.metadata() {
        Ok(meta) => meta.len(),
        Err(err) => return ReadOutcome::Unparseable(format!("metadata failed: {err}")),
    };
    let window = max_read_bytes.max(1) as u64;
    let seeked = file_len > window;
    if seeked {
        if let Err(err) = file.seek(SeekFrom::Start(file_len - window)) {
            return ReadOutcome::Unparseable(format!("seek failed: {err}"));
        }
    }
    let mut bytes = Vec::with_capacity(file_len.min(window) as usize);
    if let Err(err) = file.take(window).read_to_end(&mut bytes) {
        return ReadOutcome::Unparseable(format!("read failed: {err}"));
    }
    let slice = if seeked {
        // Seeking into the middle of an oversized file may land mid-line or mid-UTF-8
        // codepoint; skip through the first newline byte before UTF-8 decoding.
        match bytes.iter().position(|&b| b == b'\n') {
            Some(pos) => &bytes[pos + 1..],
            None => return ReadOutcome::Parsed(Vec::new()),
        }
    } else {
        bytes.as_slice()
    };
    let text = match std::str::from_utf8(slice) {
        Ok(s) => s,
        Err(err) => return ReadOutcome::Unparseable(format!("invalid UTF-8: {err}")),
    };
    match parse_v2_file(text) {
        Ok(records) => ReadOutcome::Parsed(records),
        Err(reason) => ReadOutcome::Unparseable(reason),
    }
}

pub fn parse_v2_file(raw: &str) -> Result<Vec<PromptHistoryRecordV2>, String> {
    let mut records = Vec::new();
    for (idx, line) in raw.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let rec: PromptHistoryRecordV2 = serde_json::from_str(line)
            .map_err(|err| format!("line {}: {err}", idx + 1))?;
        records.push(rec);
    }
    Ok(records)
}

pub fn serialize_v2_records(records: &[PromptHistoryRecordV2]) -> Result<Vec<u8>, RpcError> {
    let mut out = Vec::new();
    for rec in records {
        let line = serde_json::to_string(rec).map_err(|err| RpcError {
            code: "serialization_error".to_string(),
            message: err.to_string(),
            http_status: None,
            retryable: Some(false),
            raw: None,
        })?;
        out.extend_from_slice(line.as_bytes());
        out.push(b'\n');
    }
    Ok(out)
}

fn read_dedup_ids(path: &Path) -> Vec<String> {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Vec<String>>(&bytes).ok())
        .unwrap_or_default()
}

fn record_dedup_id(
    parent: &Path,
    dedup_path: &Path,
    ids: &mut Vec<String>,
    id: &str,
) -> Result<(), RpcError> {
    if !ids.iter().any(|existing| existing == id) {
        ids.push(id.to_string());
    }
    if ids.len() > MAX_DEDUP_ENTRY_IDS {
        let excess = ids.len() - MAX_DEDUP_ENTRY_IDS;
        ids.drain(..excess);
    }
    let bytes = serde_json::to_vec(ids).map_err(|err| RpcError {
        code: "serialization_error".to_string(),
        message: err.to_string(),
        http_status: None,
        retryable: Some(false),
        raw: None,
    })?;
    atomic_write_sibling_named(parent, PROMPT_HISTORY_DEDUP_NAME, dedup_path, &bytes)
}

fn atomic_write_sibling(parent: &Path, target: &Path, payload: &[u8]) -> Result<(), RpcError> {
    atomic_write_sibling_named(parent, PROMPT_HISTORY_FILE_NAME, target, payload)
}

fn atomic_write_sibling_named(
    parent: &Path,
    prefix: &str,
    target: &Path,
    payload: &[u8],
) -> Result<(), RpcError> {
    let tmp_name = format!(
        ".{}.tmp.{}.{}",
        prefix,
        std::process::id(),
        Uuid::new_v4().simple()
    );
    let tmp_path = parent.join(tmp_name);
    let write_res = (|| -> std::io::Result<()> {
        let mut tmp_file = create_private_temp_file(&tmp_path)?;
        tmp_file.write_all(payload)?;
        tmp_file.sync_all()?;
        drop(tmp_file);
        fs::rename(&tmp_path, target)?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(io_rpc_error("atomic write prompt history", err));
    }
    Ok(())
}

fn create_private_temp_file(path: &Path) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

fn io_rpc_error(action: &str, err: std::io::Error) -> RpcError {
    RpcError {
        code: "io_error".to_string(),
        message: format!("{action}: {err}"),
        http_status: None,
        retryable: Some(false),
        raw: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::sync::Arc;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "pt-prompt-history-{label}-{}",
            Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[tokio::test]
    async fn accepted_prompts_queue_behind_lock_and_survive_failed_append() {
        let root = temp_dir("accepted");
        let store = PromptHistoryStore::new(Some(root.clone()));
        let path = store.history_file_path(&root).unwrap();
        let parent = path.parent().unwrap();
        fs::create_dir_all(parent).unwrap();
        let lock = File::create(parent.join(PROMPT_HISTORY_LOCK_NAME)).unwrap();
        lock.lock().unwrap();
        let bad = root.join("bad");
        fs::write(store.history_file_path(&bad).unwrap().parent().unwrap(), "blocked").unwrap();
        store.record_accepted(root.clone(), "first".into());
        store.record_accepted(bad, "failed".into());
        store.record_accepted(root.clone(), "second".into());
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        assert!(!path.exists());
        drop(lock);
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while store.pending.lock().unwrap().has_pending_work() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        }).await.unwrap();
        assert_eq!(store.read(&root).entries, ["first", "second"]);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn locked_project_does_not_block_or_drop_other_projects() {
        let root = temp_dir("per-project-isolation");
        let project_a = root.join("project-a");
        let project_b = root.join("project-b");
        fs::create_dir_all(&project_a).unwrap();
        fs::create_dir_all(&project_b).unwrap();

        let store = PromptHistoryStore::new(Some(root.join("prompt_history")));
        let path_a = store.history_file_path(&project_a).unwrap();
        let parent_a = path_a.parent().unwrap();
        fs::create_dir_all(parent_a).unwrap();
        let lock_a = File::create(parent_a.join(PROMPT_HISTORY_LOCK_NAME)).unwrap();
        lock_a.lock().unwrap();

        // Fill project A well past its per-project queue cap while its lock is held.
        for i in 0..(MAX_PENDING_PROMPTS_PER_PROJECT + 16) {
            store.record_accepted(project_a.clone(), format!("a-{i}"));
        }

        // Concurrently enqueue prompts for project B; they must persist promptly
        // without blocking on project A or being dropped by project A's full queue.
        let expected_b: Vec<String> = (0..10).map(|i| format!("b-{i}")).collect();
        for prompt in &expected_b {
            store.record_accepted(project_b.clone(), prompt.clone());
        }

        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while store.read(&project_b).entries != expected_b {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("project B writes must complete while project A is locked");

        // Project A is still blocked behind its advisory lock.
        assert!(!path_a.exists());

        // Releasing project A's lock lets its queued entries drain and cleans up idle state.
        drop(lock_a);
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while store.pending.lock().unwrap().has_pending_work() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("project A drains after lock release");

        let a_entries = store.read(&project_a).entries;
        assert_eq!(a_entries.first().map(String::as_str), Some("a-0"));
        assert!(
            a_entries.len() <= MAX_PENDING_PROMPTS_PER_PROJECT + 1,
            "project A should bound queued entries while blocked, got {}",
            a_entries.len()
        );
        let scheduler = store.pending.lock().unwrap();
        assert!(scheduler.projects.is_empty());
        assert_eq!(scheduler.active_workers, 0);
        drop(scheduler);

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn upstream_v0104_byte_level_fixture_compatibility() {
        assert_eq!(project_dir_key(Path::new("/Users/timo")), "Users_timo");
        assert_eq!(
            project_dir_key(Path::new("/Users/timo/.local/share/polytoken")),
            "Users_timo_.local_share_polytoken"
        );
        assert_eq!(
            project_dir_key(Path::new("/Users/timo/src/pantoken/.workspaces/issue-43")),
            "Users_timo_src_pantoken_.workspaces_issue-43"
        );
        assert_eq!(
            project_dir_key(Path::new("/Users/timo/projects/foo_")),
            "Users_timo_projects_foo"
        );
        assert_eq!(
            project_dir_key(Path::new("/Users/timo/My  Project")),
            "Users_timo_My_Project"
        );
        assert_eq!(project_dir_key(Path::new("/tmp/a//b")), "tmp_a_b");
        assert_eq!(project_dir_key(Path::new("/")), "root");

        let root = temp_dir("compat");
        let project = root.join("demo-repo");
        fs::create_dir_all(&project).unwrap();
        let store = PromptHistoryStore::new(Some(root.join("prompt_history")));

        // Seed exact upstream Polytoken v0.10.4 NDJSON bytes.
        let expected_bytes = concat!(
            "{\"text\":\"Inspect crate layout\",\"kind\":\"prompt\",\"seq\":0}\n",
            "{\"text\":\"Add Ctrl+R search\\nwith multiline\",\"kind\":\"prompt\",\"seq\":1}\n"
        );
        let file_path = store.history_file_path(&project).unwrap();
        fs::create_dir_all(file_path.parent().unwrap()).unwrap();
        fs::write(&file_path, expected_bytes).unwrap();

        let read_res = store.read(&project);
        assert!(!read_res.read_only);
        assert!(read_res.notice.is_none());
        assert_eq!(
            read_res.entries,
            vec![
                "Inspect crate layout".to_string(),
                "Add Ctrl+R search\nwith multiline".to_string(),
            ]
        );

        // Append a new entry and verify exact byte-level format on disk.
        let app = store.append(&project, "Run cargo clippy").unwrap();
        assert!(app.appended);
        assert!(!app.read_only);
        assert!(app.notice.is_none());

        let on_disk = fs::read_to_string(&file_path).unwrap();
        let expected_after = format!(
            "{}{}",
            expected_bytes,
            "{\"text\":\"Run cargo clippy\",\"kind\":\"prompt\",\"seq\":2}\n"
        );
        assert_eq!(on_disk, expected_after);

        // Consecutive duplicate and blank prompts are ignored without mutating the file.
        let dup = store.append(&project, "Run cargo clippy").unwrap();
        assert!(!dup.appended);
        let blank = store.append(&project, "   \n\t  ").unwrap();
        assert!(!blank.appended);
        assert_eq!(fs::read_to_string(&file_path).unwrap(), expected_after);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn concurrent_appends_lose_zero_entries_and_stay_valid() {
        let root = temp_dir("concurrent");
        let project = root.join("repo");
        fs::create_dir_all(&project).unwrap();
        let store = Arc::new(PromptHistoryStore::new(Some(root.join("prompt_history"))));

        let threads: Vec<_> = (0..4)
            .map(|worker| {
                let store = Arc::clone(&store);
                let project = project.clone();
                std::thread::spawn(move || {
                    for i in 0..15 {
                        let msg = format!("worker-{worker}-prompt-{i}");
                        let res = store.append(&project, &msg).expect("append succeeds");
                        assert!(res.appended);
                        assert!(!res.read_only);
                    }
                })
            })
            .collect();
        for handle in threads {
            handle.join().expect("thread joins cleanly");
        }

        let res = store.read(&project);
        assert!(!res.read_only);
        assert!(res.notice.is_none());
        assert_eq!(res.entries.len(), 60);

        let set: HashSet<String> = res.entries.into_iter().collect();
        assert_eq!(set.len(), 60);
        for worker in 0..4 {
            for i in 0..15 {
                assert!(set.contains(&format!("worker-{worker}-prompt-{i}")));
            }
        }

        // Verify raw file has valid strictly increasing seq values.
        let raw = fs::read_to_string(store.history_file_path(&project).unwrap()).unwrap();
        let parsed = parse_v2_file(&raw).expect("valid NDJSON");
        assert_eq!(parsed.len(), 60);
        for (i, rec) in parsed.iter().enumerate() {
            assert_eq!(rec.seq, i as u64);
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn unparseable_or_unknown_format_fails_closed_read_only_without_touching_file() {
        let root = temp_dir("corrupt");
        let project = root.join("repo");
        fs::create_dir_all(&project).unwrap();
        let store = PromptHistoryStore::new(Some(root.join("prompt_history")));
        let file_path = store.history_file_path(&project).unwrap();
        fs::create_dir_all(file_path.parent().unwrap()).unwrap();

        // Case 1: corrupt JSON bytes
        let corrupt_bytes = b"{\"text\":\"ok\",\"kind\":\"prompt\",\"seq\":0}\n{not valid json\n";
        fs::write(&file_path, corrupt_bytes).unwrap();

        let read_res = store.read(&project);
        assert!(read_res.read_only);
        assert!(read_res.entries.is_empty());
        let notice = read_res.notice.as_deref().expect("read-only notice");
        assert!(notice.starts_with("prompt_prompt.txt is read-only (line 2:"));
        assert!(!notice.contains(&file_path.display().to_string()));

        let append_res = store.append(&project, "Do not overwrite").unwrap();
        assert!(!append_res.appended);
        assert!(append_res.read_only);
        assert!(append_res.notice.is_some());
        assert_eq!(fs::read(&file_path).unwrap(), corrupt_bytes);

        // Case 2: unknown future schema field fails closed (deny_unknown_fields)
        let unknown_v3 = b"{\"text\":\"future\",\"kind\":\"prompt\",\"seq\":0,\"v3_meta\":true}\n";
        fs::write(&file_path, unknown_v3).unwrap();
        let read_v3 = store.read(&project);
        assert!(read_v3.read_only);
        assert!(read_v3.notice.is_some());
        let append_v3 = store.append(&project, "Do not overwrite v3").unwrap();
        assert!(!append_v3.appended);
        assert!(append_v3.read_only);
        assert_eq!(fs::read(&file_path).unwrap(), unknown_v3);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ssh_host_returns_unsupported_remote() {
        assert!(ensure_local_host(None).is_ok());
        assert!(ensure_local_host(Some("local")).is_ok());
        let err = ensure_local_host(Some("ssh:mac-mini")).unwrap_err();
        assert_eq!(err.code, "unsupported_remote");
        assert!(err.message.contains("SSH"));
    }

    #[test]
    fn isolated_override_ignores_ambient_config_env() {
        let data_dir = Path::new("/tmp/pt-isolated/data");
        let isolated_cfg = Path::new("/tmp/pt-isolated/config");
        let ambient = pt_fleet::AmbientConfigEnv {
            polytoken_config_path: Some("/ambient/polytoken-config-path".into()),
            polytoken_data_dir: None,
            polytoken_data_path: None,
            xdg_config_home: Some("/ambient/xdg".into()),
            home: Some(std::ffi::OsString::from("/ambient/home")),
        };

        let resolved_with_cfg = resolve_prompt_history_base_dir_with_env(
            Some(data_dir),
            Some(isolated_cfg),
            &ambient,
        );
        assert_eq!(
            resolved_with_cfg,
            Some(PathBuf::from("/tmp/pt-isolated/config/prompt_history"))
        );

        let resolved_without_cfg =
            resolve_prompt_history_base_dir_with_env(Some(data_dir), None, &ambient);
        assert_eq!(
            resolved_without_cfg,
            Some(PathBuf::from("/tmp/pt-isolated/config/prompt_history"))
        );
    }

    #[test]
    fn non_isolated_honors_explicit_config_first_then_data_override_isolation_then_ambient_precedence() {
        let ambient_full = pt_fleet::AmbientConfigEnv {
            polytoken_config_path: Some("/custom/config-root".into()),
            polytoken_data_dir: None,
            polytoken_data_path: None,
            xdg_config_home: Some("/xdg/config".into()),
            home: Some(std::ffi::OsString::from("/Users/tester")),
        };

        // Explicit isolated config dir wins first even when data_dir_override is None.
        let resolved_explicit_dir = resolve_prompt_history_base_dir_with_env(
            None,
            Some(Path::new("/explicit/config-override")),
            &ambient_full,
        );
        assert_eq!(
            resolved_explicit_dir,
            Some(PathBuf::from("/explicit/config-override/prompt_history"))
        );

        // Ambient POLYTOKEN_DATA_DIR / POLYTOKEN_DATA_PATH without matching POLYTOKEN_CONFIG_PATH
        // disables ambient XDG/HOME lookup.
        let ambient_data_only = pt_fleet::AmbientConfigEnv {
            polytoken_config_path: None,
            polytoken_data_dir: Some("/tmp/pt-data-override".into()),
            polytoken_data_path: None,
            xdg_config_home: Some("/xdg/config".into()),
            home: Some(std::ffi::OsString::from("/Users/tester")),
        };
        assert_eq!(
            resolve_prompt_history_base_dir_with_env(None, None, &ambient_data_only),
            None
        );

        // POLYTOKEN_CONFIG_PATH is used literally without appending `polytoken`.
        let resolved_explicit =
            resolve_prompt_history_base_dir_with_env(None, None, &ambient_full);
        assert_eq!(
            resolved_explicit,
            Some(PathBuf::from("/custom/config-root/prompt_history"))
        );

        // Falls back to XDG_CONFIG_HOME/polytoken when POLYTOKEN_CONFIG_PATH is unset/blank.
        let ambient_xdg = pt_fleet::AmbientConfigEnv {
            polytoken_config_path: Some("   ".into()),
            polytoken_data_dir: None,
            polytoken_data_path: None,
            xdg_config_home: Some("/xdg/config".into()),
            home: Some(std::ffi::OsString::from("/Users/tester")),
        };
        let resolved_xdg = resolve_prompt_history_base_dir_with_env(None, None, &ambient_xdg);
        assert_eq!(
            resolved_xdg,
            Some(PathBuf::from("/xdg/config/polytoken/prompt_history"))
        );

        // Falls back to HOME/.config/polytoken when both POLYTOKEN_CONFIG_PATH and XDG_CONFIG_HOME are unset.
        let ambient_home = pt_fleet::AmbientConfigEnv {
            polytoken_config_path: None,
            polytoken_data_dir: None,
            polytoken_data_path: None,
            xdg_config_home: None,
            home: Some(std::ffi::OsString::from("/Users/tester")),
        };
        let resolved_home = resolve_prompt_history_base_dir_with_env(None, None, &ambient_home);
        assert_eq!(
            resolved_home,
            Some(PathBuf::from(
                "/Users/tester/.config/polytoken/prompt_history"
            ))
        );
    }

    #[test]
    fn append_trims_oldest_entries_per_kind_beyond_max_entries() {
        assert_eq!(DEFAULT_MAX_PROMPT_HISTORY_ENTRIES, 1_000);

        let root = temp_dir("retention");
        let project = root.join("repo");
        fs::create_dir_all(&project).unwrap();
        let store = PromptHistoryStore::new(Some(root.join("prompt_history"))).with_max_entries(3);
        let file_path = store.history_file_path(&project).unwrap();
        fs::create_dir_all(file_path.parent().unwrap()).unwrap();

        // Seed existing prompt + command records to verify trimming is applied per kind.
        let seeded = concat!(
            "{\"text\":\"cmd-1\",\"kind\":\"command\",\"seq\":0}\n",
            "{\"text\":\"prompt-1\",\"kind\":\"prompt\",\"seq\":1}\n",
            "{\"text\":\"cmd-2\",\"kind\":\"command\",\"seq\":2}\n",
            "{\"text\":\"prompt-2\",\"kind\":\"prompt\",\"seq\":3}\n"
        );
        fs::write(&file_path, seeded).unwrap();

        for i in 3..=5 {
            let res = store.append(&project, &format!("prompt-{i}")).unwrap();
            assert!(res.appended);
            assert!(!res.read_only);
        }

        let read_res = store.read(&project);
        assert!(!read_res.read_only);
        assert_eq!(
            read_res.entries,
            vec![
                "prompt-3".to_string(),
                "prompt-4".to_string(),
                "prompt-5".to_string(),
            ]
        );

        // Verify persisted file retained the 2 command records and only the newest 3 prompt records in order.
        let raw = fs::read_to_string(&file_path).unwrap();
        let parsed = parse_v2_file(&raw).expect("valid NDJSON");
        let summary: Vec<(PromptHistoryKind, &str)> =
            parsed.iter().map(|r| (r.kind, r.text.as_str())).collect();
        assert_eq!(
            summary,
            vec![
                (PromptHistoryKind::Command, "cmd-1"),
                (PromptHistoryKind::Command, "cmd-2"),
                (PromptHistoryKind::Prompt, "prompt-3"),
                (PromptHistoryKind::Prompt, "prompt-4"),
                (PromptHistoryKind::Prompt, "prompt-5"),
            ]
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn worker_slot_released_atomically_on_empty_queue_and_reused_while_others_stall() {
        let root = temp_dir("worker-slot-reuse");
        let store = PromptHistoryStore::new(Some(root.join("prompt_history")));

        // Hold advisory locks on MAX_CONCURRENT_HISTORY_WORKERS - 1 projects so
        // 7 of the 8 worker slots are genuinely stalled inside `append()`.
        let stalled_count = MAX_CONCURRENT_HISTORY_WORKERS - 1;
        let mut held_locks = Vec::with_capacity(stalled_count);
        let mut stalled_projects = Vec::with_capacity(stalled_count);
        for i in 0..stalled_count {
            let project = root.join(format!("stalled-{i}"));
            fs::create_dir_all(&project).unwrap();
            let file_path = store.history_file_path(&project).unwrap();
            let parent = file_path.parent().unwrap();
            fs::create_dir_all(parent).unwrap();
            let lock_file = OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .truncate(false)
                .open(parent.join(PROMPT_HISTORY_LOCK_NAME))
                .unwrap();
            lock_file.lock().unwrap();
            held_locks.push(lock_file);
            stalled_projects.push(project);
        }

        for (i, project) in stalled_projects.iter().enumerate() {
            store.record_accepted(project.clone(), format!("stalled-prompt-{i}"));
        }

        // Wait until all 7 workers have picked up their stalled projects.
        let wait_deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            {
                let sched = store.pending.lock().unwrap();
                if sched.active_workers == stalled_count && sched.ready.is_empty() {
                    break;
                }
            }
            assert!(
                std::time::Instant::now() < wait_deadline,
                "timed out waiting for stalled workers to occupy slots"
            );
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }

        // Deterministically verify that an 8th worker observing an empty queue
        // decrements `active_workers` back to 7 without double-decrementing on Drop.
        {
            let mut sched = store.pending.lock().unwrap();
            sched.active_workers = MAX_CONCURRENT_HISTORY_WORKERS;
        }
        store.run_history_worker();
        {
            let sched = store.pending.lock().unwrap();
            assert_eq!(
                sched.active_workers, stalled_count,
                "empty-queue exit must decrement active_workers exactly once"
            );
        }

        // Rapidly enqueue prompts for an unlocked project across repeated single-slot
        // exit/respawn cycles while the other 7 workers remain stalled. None may stall.
        let fast_project = root.join("fast-project");
        fs::create_dir_all(&fast_project).unwrap();
        let rounds = 20;
        for i in 0..rounds {
            let prompt = format!("fast-prompt-{i}");
            store.record_accepted(fast_project.clone(), prompt.clone());
            let round_deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            loop {
                let hist = store.read(&fast_project);
                if hist.entries.last().map(String::as_str) == Some(prompt.as_str()) {
                    break;
                }
                assert!(
                    std::time::Instant::now() < round_deadline,
                    "prompt {i} stalled (lost wakeup) while {stalled_count} other workers were blocked"
                );
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        }

        // Release the 7 stalled locks and confirm all stalled projects drain cleanly.
        drop(held_locks);
        let drain_deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            if !store.pending.lock().unwrap().has_pending_work() {
                break;
            }
            assert!(
                std::time::Instant::now() < drain_deadline,
                "stalled projects did not drain after releasing locks"
            );
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }

        for (i, project) in stalled_projects.iter().enumerate() {
            assert_eq!(
                store.read(project).entries,
                vec![format!("stalled-prompt-{i}")]
            );
        }
        assert_eq!(store.read(&fast_project).entries.len(), rounds);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn append_with_entry_id_deduplicates_even_across_interleaved_prompts() {
        let root = temp_dir("entry-id-dedup");
        let project = root.join("repo");
        fs::create_dir_all(&project).unwrap();
        let store = PromptHistoryStore::new(Some(root.join("prompt_history")));

        let first = store
            .append_with_entry_id(&project, "first prompt", Some("id-1"))
            .unwrap();
        assert!(first.appended);

        let second = store
            .append_with_entry_id(&project, "second prompt", Some("id-2"))
            .unwrap();
        assert!(second.appended);

        // Retrying id-1 after an interleaved prompt must NOT append a duplicate.
        let retry = store
            .append_with_entry_id(&project, "first prompt", Some("id-1"))
            .unwrap();
        assert!(!retry.appended);
        assert_eq!(
            store.read(&project).entries,
            vec!["first prompt".to_string(), "second prompt".to_string()]
        );

        // A genuinely new entry_id with the same text appends normally.
        let fresh = store
            .append_with_entry_id(&project, "first prompt", Some("id-3"))
            .unwrap();
        assert!(fresh.appended);
        assert_eq!(
            store.read(&project).entries,
            vec![
                "first prompt".to_string(),
                "second prompt".to_string(),
                "first prompt".to_string(),
            ]
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_newest_bounded_returns_newest_page_within_json_budget_and_leaves_file_untouched() {
        let root = temp_dir("bounded-read");
        let project = root.join("repo");
        fs::create_dir_all(&project).unwrap();
        let store = PromptHistoryStore::new(Some(root.join("prompt_history")));

        // Include quotes and control characters so JSON escaping expands significantly.
        for i in 0..40 {
            let text = format!("entry-{i:02}-\"{}\"", "x\\\n".repeat(40));
            store.append(&project, &text).unwrap();
        }
        let file_path = store.history_file_path(&project).unwrap();
        let original_disk_bytes = fs::read(&file_path).unwrap();

        let full_resp = store.read(&project);
        let full_json_len = serde_json::to_vec(&crate::ControlResponse::PromptHistoryRead(
            full_resp.clone(),
        ))
        .unwrap()
        .len();
        assert!(
            full_json_len > 6_000,
            "fixture must exceed test budget, got {full_json_len}"
        );

        // Request a tight budget smaller than the full JSON (and small enough to also
        // exercise the bounded tail-seek path when the file exceeds 4x the budget).
        let budget = 1_500usize;
        let bounded = store.read_newest_bounded(&project, budget);
        assert!(!bounded.read_only);
        assert!(bounded.notice.is_none());
        assert!(
            !bounded.entries.is_empty(),
            "newest entries must be returned within budget"
        );
        assert!(
            bounded.entries.len() < full_resp.entries.len(),
            "bounded read must trim older entries"
        );

        // Returned entries must be an exact suffix of the full history (newest page, oldest->newest).
        let expected_suffix =
            &full_resp.entries[full_resp.entries.len() - bounded.entries.len()..];
        assert_eq!(bounded.entries, expected_suffix);

        // Full ControlResponse JSON must fit strictly within the budget.
        let wire_bytes =
            serde_json::to_vec(&crate::ControlResponse::PromptHistoryRead(bounded)).unwrap();
        assert!(
            wire_bytes.len() <= budget,
            "wire payload {} exceeded budget {budget}",
            wire_bytes.len()
        );

        // Oversized history file on disk must remain completely untouched.
        assert_eq!(fs::read(&file_path).unwrap(), original_disk_bytes);

        let _ = fs::remove_dir_all(&root);
    }
}

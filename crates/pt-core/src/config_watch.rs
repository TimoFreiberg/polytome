//! Dedicated Polytoken `config.yaml` watcher and automatic reload coordination.
//!
//! Watches the resolved local Polytoken config root (independent of project tabs),
//! follows symlink target replacements, rearms on directory creation/rename/recreation
//! (including same-path inode replacements), coalesces save bursts, and advances a
//! monotonically increasing config generation.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex as StdMutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
pub use pt_bridge::ConfigWatcherStatus;
use tokio::sync::Notify;

pub const DEFAULT_CONFIG_WATCH_DEBOUNCE: Duration = Duration::from_millis(300);
pub const DEFAULT_QUEUED_RELOAD_TIMEOUT: Duration = Duration::from_secs(20);
pub const AUTO_RELOAD_MAX_TRANSIENT_RETRIES: u32 = 3;

/// Identity of an app-managed local daemon instance eligible for automatic config reload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ManagedDaemonInstance {
    pub instance_token: u64,
    pub session_id: String,
    pub pid: Option<u32>,
    pub port: Option<u16>,
    pub daemon_epoch: Option<String>,
}

/// Explicit origin of any pending reload state for a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum PendingReloadOrigin {
    #[default]
    None,
    SchedulerHold,
    DaemonQueued {
        generation: Option<u64>,
        deadline: tokio::time::Instant,
    },
    ManualInFlight,
}

/// Per-daemon automatic reload scheduling state (scoped to one `instance_token`).
#[derive(Debug, Clone, Default)]
pub(crate) struct DaemonReloadScheduleState {
    pub instance_token: u64,
    pub dirty_generation: Option<u64>,
    pub confirmed_generation: u64,
    pub failed_generation: Option<u64>,
    pub retry_count: u32,
    pub next_retry_at: Option<tokio::time::Instant>,
    pub pending_origin: PendingReloadOrigin,
}

/// Outcome of verifying or binding a managed daemon's `daemon_epoch`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EpochVerifyResult {
    Matched,
    MismatchedAndRetired,
    StaleOrAbsent,
}

/// Outcome of clearing a `DaemonQueued` wait on an unconfirmed SSE completion event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum QueuedClearOutcome {
    NoOp,
    ScheduledRetry,
    Exhausted,
}

/// Outcome of scheduling a bounded exponential-backoff retry for `(expected_token, gen)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RetryOutcome {
    Scheduled,
    Exhausted,
    Superseded,
    StaleInstance,
}

struct ManagedDaemonEntry {
    instance: ManagedDaemonInstance,
    schedule: DaemonReloadScheduleState,
}

struct CoordinatorState {
    latest_generation: u64,
    next_instance_token: u64,
    entries: HashMap<String, ManagedDaemonEntry>,
}

/// Thread-safe coordinator owning BOTH app-managed local daemon registrations and their
/// automatic reload scheduling state under a single authoritative mutex.
pub(crate) struct AutoReloadCoordinator {
    state: StdMutex<CoordinatorState>,
    watcher_status: StdMutex<ConfigWatcherStatus>,
    wake: Arc<Notify>,
}

impl AutoReloadCoordinator {
    pub fn new(initial_status: ConfigWatcherStatus) -> Self {
        Self {
            state: StdMutex::new(CoordinatorState {
                latest_generation: 0,
                next_instance_token: 1,
                entries: HashMap::new(),
            }),
            watcher_status: StdMutex::new(initial_status),
            wake: Arc::new(Notify::new()),
        }
    }

    pub fn wake_handle(&self) -> Arc<Notify> {
        Arc::clone(&self.wake)
    }

    pub fn notify_wake(&self) {
        self.wake.notify_one();
    }

    pub fn watcher_status(&self) -> ConfigWatcherStatus {
        self.watcher_status
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    pub fn set_watcher_status(&self, status: ConfigWatcherStatus) {
        if let Ok(mut slot) = self.watcher_status.lock() {
            *slot = status;
        }
    }

    pub fn current_generation(&self) -> u64 {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .latest_generation
    }

    /// Atomically registers a newly app-managed local daemon instance under the single mutex,
    /// allocating a fresh monotonic `instance_token`, resetting any prior scheduling state, and
    /// marking it dirty immediately if a config generation settled after `gen_before_launch`.
    pub fn register_managed(
        &self,
        session_key: &str,
        session_id: String,
        pid: Option<u32>,
        port: Option<u16>,
        daemon_epoch: Option<String>,
        gen_before_launch: u64,
    ) -> u64 {
        let (token, should_wake) = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let token = state.next_instance_token;
            state.next_instance_token = state.next_instance_token.saturating_add(1);
            let dirty_generation =
                (state.latest_generation > gen_before_launch).then_some(state.latest_generation);
            state.entries.insert(
                session_key.to_string(),
                ManagedDaemonEntry {
                    instance: ManagedDaemonInstance {
                        instance_token: token,
                        session_id,
                        pid,
                        port,
                        daemon_epoch,
                    },
                    schedule: DaemonReloadScheduleState {
                        instance_token: token,
                        dirty_generation,
                        confirmed_generation: gen_before_launch,
                        failed_generation: None,
                        retry_count: 0,
                        next_retry_at: None,
                        pending_origin: PendingReloadOrigin::None,
                    },
                },
            );
            (token, dirty_generation.is_some())
        };
        if should_wake {
            self.wake.notify_one();
        }
        token
    }

    /// Advances `latest_generation` and marks ONLY currently registered managed local daemon
    /// instances dirty. Never creates, resurrects, or replaces entries.
    pub fn on_config_generation(&self, gen: u64) {
        let should_wake = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.latest_generation = state.latest_generation.max(gen);
            for entry in state.entries.values_mut() {
                if entry.schedule.dirty_generation.is_none_or(|cur| gen > cur) {
                    entry.schedule.dirty_generation = Some(gen);
                    entry.schedule.retry_count = 0;
                    entry.schedule.next_retry_at = None;
                }
            }
            !state.entries.is_empty()
        };
        if should_wake {
            self.wake.notify_one();
        }
    }

    pub fn get_instance(&self, session_key: &str) -> Option<ManagedDaemonInstance> {
        self.state
            .lock()
            .ok()
            .and_then(|s| s.entries.get(session_key).map(|e| e.instance.clone()))
    }

    pub fn is_current_token(&self, session_key: &str, expected_token: u64) -> bool {
        self.state.lock().ok().is_some_and(|s| {
            s.entries
                .get(session_key)
                .is_some_and(|e| e.instance.instance_token == expected_token)
        })
    }

    /// Unconditionally retires `session_key` (e.g. on archive). Returns true if it was managed.
    pub fn retire_session(&self, session_key: &str) -> bool {
        self.state
            .lock()
            .ok()
            .and_then(|mut s| s.entries.remove(session_key))
            .is_some()
    }

    /// Retires `session_key` ONLY if its currently registered `instance_token == expected_token`.
    pub fn retire_if_token(&self, session_key: &str, expected_token: u64) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        if state
            .entries
            .get(session_key)
            .is_some_and(|e| e.instance.instance_token == expected_token)
        {
            state.entries.remove(session_key);
            true
        } else {
            false
        }
    }

    /// Reconciles all registered managed local daemons against a predicate, atomically retiring
    /// any entry for which `is_still_same_live_local(key, instance)` returns false.
    pub fn reconcile_with<F>(&self, is_still_same_live_local: F) -> Vec<String>
    where
        F: Fn(&str, &ManagedDaemonInstance) -> bool,
    {
        let Ok(mut state) = self.state.lock() else {
            return Vec::new();
        };
        let to_remove: Vec<String> = state
            .entries
            .iter()
            .filter(|(key, entry)| !is_still_same_live_local(key, &entry.instance))
            .map(|(key, _)| key.clone())
            .collect();
        for key in &to_remove {
            state.entries.remove(key);
        }
        to_remove
    }

    /// Token-qualified `daemon_epoch` binding/verification. Stale probes from a replaced instance
    /// return `StaleOrAbsent` without retiring the newer instance.
    pub fn bind_or_verify_epoch(
        &self,
        session_key: &str,
        expected_token: u64,
        epoch: &str,
    ) -> EpochVerifyResult {
        let Ok(mut state) = self.state.lock() else {
            return EpochVerifyResult::StaleOrAbsent;
        };
        let Some(entry) = state.entries.get_mut(session_key) else {
            return EpochVerifyResult::StaleOrAbsent;
        };
        if entry.instance.instance_token != expected_token {
            return EpochVerifyResult::StaleOrAbsent;
        }
        match &entry.instance.daemon_epoch {
            None => {
                entry.instance.daemon_epoch = Some(epoch.to_string());
                EpochVerifyResult::Matched
            }
            Some(existing) if existing == epoch => EpochVerifyResult::Matched,
            Some(_) => {
                state.entries.remove(session_key);
                EpochVerifyResult::MismatchedAndRetired
            }
        }
    }

    pub fn dirty_generation_for(&self, session_key: &str, expected_token: u64) -> Option<u64> {
        self.state.lock().ok().and_then(|s| {
            s.entries
                .get(session_key)
                .filter(|e| e.instance.instance_token == expected_token)
                .and_then(|e| e.schedule.dirty_generation)
        })
    }

    pub fn pending_origin(&self, session_key: &str) -> PendingReloadOrigin {
        self.state
            .lock()
            .ok()
            .and_then(|s| s.entries.get(session_key).map(|e| e.schedule.pending_origin))
            .unwrap_or(PendingReloadOrigin::None)
    }

    pub fn set_pending_origin(
        &self,
        session_key: &str,
        expected_token: u64,
        origin: PendingReloadOrigin,
    ) -> bool {
        let should_wake = matches!(origin, PendingReloadOrigin::DaemonQueued { .. });
        let updated = {
            let Ok(mut state) = self.state.lock() else {
                return false;
            };
            if let Some(entry) = state.entries.get_mut(session_key) {
                if entry.instance.instance_token == expected_token {
                    entry.schedule.pending_origin = origin;
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if updated && should_wake {
            self.wake.notify_one();
        }
        updated
    }

    /// Handles an unconfirmed SSE `ReloadCompleted` / status-less header clearing a `DaemonQueued`
    /// wait. Never confirms `dirty_generation`; routes the same generation through bounded
    /// exponential backoff so repeated queued completions cannot tight-loop.
    pub fn on_sse_queued_cleared(&self, session_key: &str) -> QueuedClearOutcome {
        let (outcome, should_wake) = {
            let Ok(mut state) = self.state.lock() else {
                return QueuedClearOutcome::NoOp;
            };
            let Some(entry) = state.entries.get_mut(session_key) else {
                return QueuedClearOutcome::NoOp;
            };
            let PendingReloadOrigin::DaemonQueued { generation, .. } =
                entry.schedule.pending_origin
            else {
                return QueuedClearOutcome::NoOp;
            };
            entry.schedule.pending_origin = PendingReloadOrigin::None;
            match (generation, entry.schedule.dirty_generation) {
                (Some(qgen), Some(dirty)) if dirty == qgen => {
                    entry.schedule.retry_count = entry.schedule.retry_count.saturating_add(1);
                    if entry.schedule.retry_count <= AUTO_RELOAD_MAX_TRANSIENT_RETRIES {
                        let shift = (entry.schedule.retry_count - 1).min(4);
                        let backoff = Duration::from_millis(300u64 << shift);
                        entry.schedule.next_retry_at =
                            Some(tokio::time::Instant::now() + backoff);
                        (QueuedClearOutcome::ScheduledRetry, true)
                    } else {
                        entry.schedule.failed_generation = Some(qgen);
                        entry.schedule.next_retry_at = None;
                        (QueuedClearOutcome::Exhausted, false)
                    }
                }
                (_, Some(_)) => {
                    entry.schedule.retry_count = 0;
                    entry.schedule.next_retry_at = None;
                    (QueuedClearOutcome::ScheduledRetry, true)
                }
                (_, None) => (QueuedClearOutcome::NoOp, false),
            }
        };
        if should_wake {
            self.wake.notify_one();
        }
        outcome
    }

    /// Confirms `gen` on unambiguous clean immediate HTTP success for `expected_token`.
    /// Clears `dirty_generation` ONLY if it is still `Some(gen)`.
    /// Returns `true` if a newer dirty generation is still pending and needs rescheduling.
    pub fn confirm_generation_if_unchanged(
        &self,
        session_key: &str,
        expected_token: u64,
        gen: u64,
    ) -> bool {
        let mut has_newer_dirty = false;
        if let Ok(mut state) = self.state.lock() {
            if let Some(entry) = state.entries.get_mut(session_key) {
                if entry.instance.instance_token != expected_token {
                    return false;
                }
                entry.schedule.confirmed_generation =
                    entry.schedule.confirmed_generation.max(gen);
                entry.schedule.pending_origin = PendingReloadOrigin::None;
                if entry.schedule.failed_generation == Some(gen) {
                    entry.schedule.failed_generation = None;
                }
                if entry.schedule.dirty_generation == Some(gen) {
                    entry.schedule.dirty_generation = None;
                    entry.schedule.retry_count = 0;
                    entry.schedule.next_retry_at = None;
                } else if entry.schedule.dirty_generation.is_some_and(|cur| cur > gen) {
                    entry.schedule.retry_count = 0;
                    entry.schedule.next_retry_at = None;
                    has_newer_dirty = true;
                }
            }
        }
        if has_newer_dirty {
            self.wake.notify_one();
        }
        has_newer_dirty
    }

    /// Marks `gen` as failed (config/validation/partial/deferred/unknown-field failure)
    /// so the scheduler will NOT tight-loop retrying the same broken generation.
    pub fn mark_failed_generation(&self, session_key: &str, expected_token: u64, gen: u64) {
        if let Ok(mut state) = self.state.lock() {
            if let Some(entry) = state.entries.get_mut(session_key) {
                if entry.instance.instance_token != expected_token {
                    return;
                }
                if !matches!(
                    entry.schedule.pending_origin,
                    PendingReloadOrigin::ManualInFlight
                ) {
                    entry.schedule.pending_origin = PendingReloadOrigin::None;
                }
                if entry.schedule.dirty_generation == Some(gen) {
                    entry.schedule.failed_generation = Some(gen);
                    entry.schedule.retry_count = 0;
                    entry.schedule.next_retry_at = None;
                }
            }
        }
    }

    /// Applies bounded exponential backoff for transient transport/conflict/unreachable errors
    /// on `(expected_token, gen)`.
    /// Preserves `PendingReloadOrigin::SchedulerHold` while retries remain so an earlier
    /// scheduler-authored `WaitingForIdle` is never misclassified as a foreign `PendingReload`.
    pub fn schedule_transient_retry(
        &self,
        session_key: &str,
        expected_token: u64,
        gen: u64,
    ) -> RetryOutcome {
        let outcome = {
            let Ok(mut state) = self.state.lock() else {
                return RetryOutcome::StaleInstance;
            };
            let Some(entry) = state.entries.get_mut(session_key) else {
                return RetryOutcome::StaleInstance;
            };
            if entry.instance.instance_token != expected_token {
                return RetryOutcome::StaleInstance;
            }
            if entry.schedule.dirty_generation != Some(gen) {
                return RetryOutcome::Superseded;
            }
            entry.schedule.retry_count = entry.schedule.retry_count.saturating_add(1);
            if entry.schedule.retry_count <= AUTO_RELOAD_MAX_TRANSIENT_RETRIES {
                if !matches!(
                    entry.schedule.pending_origin,
                    PendingReloadOrigin::SchedulerHold | PendingReloadOrigin::ManualInFlight
                ) {
                    entry.schedule.pending_origin = PendingReloadOrigin::None;
                }
                let shift = (entry.schedule.retry_count - 1).min(4);
                let backoff = Duration::from_millis(300u64 << shift);
                entry.schedule.next_retry_at = Some(tokio::time::Instant::now() + backoff);
                RetryOutcome::Scheduled
            } else {
                if !matches!(
                    entry.schedule.pending_origin,
                    PendingReloadOrigin::ManualInFlight
                ) {
                    entry.schedule.pending_origin = PendingReloadOrigin::None;
                }
                entry.schedule.failed_generation = Some(gen);
                entry.schedule.next_retry_at = None;
                RetryOutcome::Exhausted
            }
        };
        if outcome == RetryOutcome::Scheduled {
            self.wake.notify_one();
        }
        outcome
    }

    /// Returns `(due_candidates, any_pending_work, earliest_deadline, has_scheduler_hold)`.
    pub fn collect_due(
        &self,
        now: tokio::time::Instant,
    ) -> (
        Vec<(String, u64)>,
        bool,
        Option<tokio::time::Instant>,
        bool,
    ) {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut due = Vec::new();
        let mut any_pending_work = false;
        let mut earliest_deadline: Option<tokio::time::Instant> = None;
        let mut has_scheduler_hold = false;

        let mut push_deadline = |d: tokio::time::Instant| {
            earliest_deadline = Some(match earliest_deadline {
                Some(cur) => cur.min(d),
                None => d,
            });
        };

        for (key, entry) in state.entries.iter() {
            let st = &entry.schedule;
            if let PendingReloadOrigin::DaemonQueued { deadline, .. } = st.pending_origin {
                any_pending_work = true;
                if now >= deadline {
                    due.push((key.clone(), st.instance_token));
                } else {
                    push_deadline(deadline);
                }
                continue;
            }

            if matches!(st.pending_origin, PendingReloadOrigin::ManualInFlight) {
                if st
                    .dirty_generation
                    .is_some_and(|gen| st.failed_generation != Some(gen))
                {
                    any_pending_work = true;
                    has_scheduler_hold = true;
                }
                continue;
            }

            let Some(gen) = st.dirty_generation else {
                continue;
            };
            if st.failed_generation == Some(gen) {
                continue;
            }
            any_pending_work = true;
            match st.next_retry_at {
                Some(deadline) if deadline > now => {
                    push_deadline(deadline);
                }
                _ => {
                    if matches!(st.pending_origin, PendingReloadOrigin::SchedulerHold) {
                        has_scheduler_hold = true;
                    }
                    due.push((key.clone(), st.instance_token));
                }
            }
        }
        due.sort_by(|a, b| a.0.cmp(&b.0));
        (due, any_pending_work, earliest_deadline, has_scheduler_hold)
    }

    pub fn has_any_active_dirty(&self) -> bool {
        let Ok(state) = self.state.lock() else {
            return false;
        };
        state.entries.values().any(|entry| {
            let st = &entry.schedule;
            matches!(st.pending_origin, PendingReloadOrigin::DaemonQueued { .. })
                || st
                    .dirty_generation
                    .is_some_and(|gen| st.failed_generation != Some(gen))
        })
    }
}

// ============================================================================
// Dedicated OS Config Watcher
// ============================================================================

enum WatcherMsg {
    Event(Event),
    Error(String),
    Stop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DirIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
}

fn dir_identity(path: &Path) -> Option<DirIdentity> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_dir() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(DirIdentity {
            dev: meta.dev(),
            ino: meta.ino(),
        })
    }
    #[cfg(not(unix))]
    {
        Some(DirIdentity {})
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ConfigSnapshot {
    exists: bool,
    symlink_target: Option<PathBuf>,
    canonical_target: Option<PathBuf>,
    content: Option<Vec<u8>>,
}

impl ConfigSnapshot {
    fn capture(config_file: &Path) -> Self {
        let symlink_target = std::fs::read_link(config_file).ok();
        let canonical_target = std::fs::canonicalize(config_file).ok();
        let content = std::fs::read(config_file).ok();
        let exists = content.is_some()
            || std::fs::symlink_metadata(config_file).is_ok()
            || canonical_target.is_some();
        Self {
            exists,
            symlink_target,
            canonical_target,
            content,
        }
    }
}

#[derive(Debug, Clone)]
struct WatchPlan {
    config_dir: PathBuf,
    canon_config_dir: Option<PathBuf>,
    config_file: PathBuf,
    canon_config_file: Option<PathBuf>,
    symlink_target_file: Option<PathBuf>,
    canon_symlink_target_file: Option<PathBuf>,
    /// Intermediate missing path segments between nearest existing ancestor and `config_dir`
    /// OR the symlink target's parent directory (inclusive).
    watched_ancestors_to_create: Vec<PathBuf>,
    /// Concrete existing directories to register with `notify::RecommendedWatcher`.
    os_dirs: HashSet<PathBuf>,
}

/// Adds `dir` (if it exists, along with its parent for rename/recreation detection) OR walks up
/// to the nearest existing ancestor while recording missing intermediate components.
fn add_dir_and_ancestors_to_plan(
    dir: &Path,
    os_dirs: &mut HashSet<PathBuf>,
    missing_ancestors: &mut Vec<PathBuf>,
) -> Option<PathBuf> {
    if dir.is_dir() {
        let canon = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
        os_dirs.insert(canon.clone());
        if let Some(parent) = dir.parent().filter(|p| p.is_dir()) {
            os_dirs.insert(std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf()));
        }
        Some(canon)
    } else {
        let mut cursor = Some(dir);
        while let Some(p) = cursor {
            if p.as_os_str().is_empty() {
                break;
            }
            if p.is_dir() {
                let canon = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
                os_dirs.insert(canon);
                break;
            }
            missing_ancestors.push(p.to_path_buf());
            cursor = p.parent();
        }
        None
    }
}

fn resolve_symlink_target_path(config_dir: &Path, config_file: &Path) -> Option<PathBuf> {
    let raw_target = std::fs::read_link(config_file).ok()?;
    let resolved = if raw_target.is_absolute() {
        raw_target
    } else {
        config_dir.join(raw_target)
    };
    Some(resolved)
}

fn compute_watch_plan(config_dir: &Path, config_file: &Path) -> WatchPlan {
    let mut os_dirs = HashSet::new();
    let mut watched_ancestors_to_create = Vec::new();

    let canon_config_dir = add_dir_and_ancestors_to_plan(
        config_dir,
        &mut os_dirs,
        &mut watched_ancestors_to_create,
    );

    let canon_config_file = std::fs::canonicalize(config_file).ok();
    let symlink_target_file = resolve_symlink_target_path(config_dir, config_file);
    let canon_symlink_target_file = symlink_target_file
        .as_ref()
        .and_then(|target| std::fs::canonicalize(target).ok())
        .or_else(|| {
            canon_config_file.as_ref().and_then(|cf| {
                let same_dir = canon_config_dir
                    .as_ref()
                    .is_some_and(|cd| cf.parent() == Some(cd.as_path()));
                (!same_dir).then(|| cf.clone())
            })
        });

    if let Some(target) = canon_symlink_target_file
        .as_ref()
        .or(symlink_target_file.as_ref())
    {
        if let Some(parent) = target.parent() {
            add_dir_and_ancestors_to_plan(parent, &mut os_dirs, &mut watched_ancestors_to_create);
        }
    }

    WatchPlan {
        config_dir: config_dir.to_path_buf(),
        canon_config_dir,
        config_file: config_file.to_path_buf(),
        canon_config_file,
        symlink_target_file,
        canon_symlink_target_file,
        watched_ancestors_to_create,
        os_dirs,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EventRelevance {
    Ignore,
    DirOrAncestorChange,
    DirectConfigChange,
}

fn path_matches_file(event_path: &Path, expected: &Path) -> bool {
    if event_path == expected {
        return true;
    }
    if event_path.file_name() != expected.file_name() {
        return false;
    }
    let (Some(ep), Some(xp)) = (event_path.parent(), expected.parent()) else {
        return false;
    };
    if ep == xp {
        return true;
    }
    match (std::fs::canonicalize(ep), std::fs::canonicalize(xp)) {
        (Ok(cep), Ok(cxp)) => cep == cxp,
        _ => false,
    }
}

fn path_matches_dir(event_path: &Path, expected_dir: &Path) -> bool {
    if event_path == expected_dir {
        return true;
    }
    match (std::fs::canonicalize(event_path), std::fs::canonicalize(expected_dir)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

fn classify_event(event: &Event, plan: &WatchPlan) -> EventRelevance {
    if matches!(event.kind, EventKind::Access(_)) {
        return EventRelevance::Ignore;
    }
    if event.paths.is_empty() {
        return EventRelevance::DirOrAncestorChange;
    }

    let mut relevance = EventRelevance::Ignore;
    for path in &event.paths {
        // 1. Direct match on `config.yaml` (raw or canonical).
        if path_matches_file(path, &plan.config_file) {
            return EventRelevance::DirectConfigChange;
        }
        if let Some(canon_dir) = &plan.canon_config_dir {
            if path_matches_file(path, &canon_dir.join("config.yaml")) {
                return EventRelevance::DirectConfigChange;
            }
        }
        if let Some(canon_file) = &plan.canon_config_file {
            if path_matches_file(path, canon_file) {
                return EventRelevance::DirectConfigChange;
            }
        }
        // 2. Direct match on symlink target file (raw or canonical).
        if let Some(target) = &plan.symlink_target_file {
            if path_matches_file(path, target) {
                return EventRelevance::DirectConfigChange;
            }
        }
        if let Some(canon_target) = &plan.canon_symlink_target_file {
            if path_matches_file(path, canon_target) {
                return EventRelevance::DirectConfigChange;
            }
        }

        // 3. Match on `config_dir` itself or missing ancestor directories (creation/rename/recreation).
        if path_matches_dir(path, &plan.config_dir)
            || plan
                .canon_config_dir
                .as_ref()
                .is_some_and(|cd| path_matches_dir(path, cd))
            || plan
                .watched_ancestors_to_create
                .iter()
                .any(|anc| path_matches_file(path, anc))
        {
            relevance = EventRelevance::DirOrAncestorChange;
            continue;
        }

        // 4. Directory-level coalesced event on symlink target's parent directory.
        if let Some(target_parent) = plan
            .canon_symlink_target_file
            .as_ref()
            .or(plan.symlink_target_file.as_ref())
            .and_then(|t| t.parent())
        {
            if path_matches_dir(path, target_parent) {
                relevance = EventRelevance::DirOrAncestorChange;
            }
        }
    }

    relevance
}

fn sync_watched_dirs(
    watcher: &mut RecommendedWatcher,
    current_dirs: &mut HashMap<PathBuf, Option<DirIdentity>>,
    desired_dirs: &HashSet<PathBuf>,
) -> Result<(), String> {
    let to_remove: Vec<PathBuf> = current_dirs
        .keys()
        .filter(|dir| !desired_dirs.contains(*dir))
        .cloned()
        .collect();
    for old_dir in to_remove {
        match watcher.unwatch(&old_dir) {
            Ok(()) => {}
            Err(err) if matches!(err.kind, notify::ErrorKind::WatchNotFound) => {}
            Err(_) => {}
        }
        current_dirs.remove(&old_dir);
    }

    for desired in desired_dirs {
        let new_id = dir_identity(desired);
        match current_dirs.get(desired) {
            Some(existing_id) if *existing_id == new_id && new_id.is_some() => {
                // Same directory inode is already watched.
            }
            Some(_) => {
                // Directory at the same path was replaced (different inode/dev): unwatch stale
                // descriptor and re-watch the new directory!
                let _ = watcher.unwatch(desired);
                watcher
                    .watch(desired, RecursiveMode::NonRecursive)
                    .map_err(|err| format!("failed to re-watch {}: {err}", desired.display()))?;
                current_dirs.insert(desired.clone(), new_id);
            }
            None => {
                watcher
                    .watch(desired, RecursiveMode::NonRecursive)
                    .map_err(|err| format!("failed to watch {}: {err}", desired.display()))?;
                current_dirs.insert(desired.clone(), new_id);
            }
        }
    }

    if current_dirs.is_empty() {
        return Err("no existing directory available to watch for config changes".to_string());
    }
    Ok(())
}

/// Handle owning the dedicated config watcher thread. Drops cleanly on `Core::drop`.
pub(crate) struct ConfigWatcherHandle {
    tx: Sender<WatcherMsg>,
    worker: Option<JoinHandle<()>>,
}

impl ConfigWatcherHandle {
    /// Start watching `config_dir` / `config_file` with `debounce`.
    /// Calls `on_generation(gen)` for each settled change and `on_status(status)` on status changes.
    pub fn start<G, S>(
        config_dir: PathBuf,
        config_file: PathBuf,
        debounce: Duration,
        on_generation: G,
        on_status: S,
    ) -> Result<Self, String>
    where
        G: Fn(u64) + Send + 'static,
        S: Fn(ConfigWatcherStatus) + Send + 'static,
    {
        let config_path_str = config_file.to_string_lossy().into_owned();
        let initial_plan = compute_watch_plan(&config_dir, &config_file);
        if initial_plan.os_dirs.is_empty() {
            return Err(format!(
                "no existing ancestor directory found for {}",
                config_dir.display()
            ));
        }

        let (tx, rx) = mpsc::channel::<WatcherMsg>();
        let cb_tx = tx.clone();
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            let msg = match res {
                Ok(ev) => WatcherMsg::Event(ev),
                Err(err) => WatcherMsg::Error(err.to_string()),
            };
            let _ = cb_tx.send(msg);
        })
        .map_err(|err| format!("failed to initialize config watcher: {err}"))?;

        let mut active_dirs = HashMap::new();
        sync_watched_dirs(&mut watcher, &mut active_dirs, &initial_plan.os_dirs)?;

        let worker = std::thread::Builder::new()
            .name("pt-config-watch".to_string())
            .spawn(move || {
                run_config_watch_loop(
                    watcher,
                    rx,
                    config_dir,
                    config_file,
                    config_path_str,
                    initial_plan,
                    active_dirs,
                    debounce,
                    on_generation,
                    on_status,
                );
            })
            .map_err(|err| format!("failed to spawn config watcher thread: {err}"))?;

        Ok(Self {
            tx,
            worker: Some(worker),
        })
    }
}

impl Drop for ConfigWatcherHandle {
    fn drop(&mut self) {
        let _ = self.tx.send(WatcherMsg::Stop);
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn rearm_watches<S>(
    watcher: &mut RecommendedWatcher,
    active_dirs: &mut HashMap<PathBuf, Option<DirIdentity>>,
    plan: &mut WatchPlan,
    config_dir: &Path,
    config_file: &Path,
    config_path_str: &str,
    last_active: &mut bool,
    on_status: &S,
) where
    S: Fn(ConfigWatcherStatus),
{
    let new_plan = compute_watch_plan(config_dir, config_file);
    match sync_watched_dirs(watcher, active_dirs, &new_plan.os_dirs) {
        Ok(()) => {
            *plan = new_plan;
            if !*last_active {
                *last_active = true;
                on_status(ConfigWatcherStatus::active(config_path_str.to_string()));
            }
        }
        Err(err_msg) => {
            if *last_active {
                *last_active = false;
                on_status(ConfigWatcherStatus::failed(
                    Some(config_path_str.to_string()),
                    err_msg,
                ));
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run_config_watch_loop<G, S>(
    mut watcher: RecommendedWatcher,
    rx: mpsc::Receiver<WatcherMsg>,
    config_dir: PathBuf,
    config_file: PathBuf,
    config_path_str: String,
    mut plan: WatchPlan,
    mut active_dirs: HashMap<PathBuf, Option<DirIdentity>>,
    debounce: Duration,
    on_generation: G,
    on_status: S,
) where
    G: Fn(u64) + Send + 'static,
    S: Fn(ConfigWatcherStatus) + Send + 'static,
{
    let mut last_settled = ConfigSnapshot::capture(&config_file);
    let mut generation: u64 = 0;
    let mut pending_deadline: Option<Instant> = None;
    let mut last_active = true;

    loop {
        let msg = match pending_deadline {
            Some(deadline) => {
                let wait = deadline.saturating_duration_since(Instant::now());
                match rx.recv_timeout(wait) {
                    Ok(m) => Some(m),
                    Err(RecvTimeoutError::Timeout) => None,
                    Err(RecvTimeoutError::Disconnected) => break,
                }
            }
            None => match rx.recv() {
                Ok(m) => Some(m),
                Err(_) => break,
            },
        };

        match msg {
            Some(WatcherMsg::Stop) => break,
            Some(WatcherMsg::Error(err_msg)) => {
                let new_plan = compute_watch_plan(&config_dir, &config_file);
                let detail = match sync_watched_dirs(&mut watcher, &mut active_dirs, &new_plan.os_dirs)
                {
                    Ok(()) => {
                        plan = new_plan;
                        err_msg
                    }
                    Err(rearm_err) => format!("{err_msg} ({rearm_err})"),
                };
                last_active = false;
                on_status(ConfigWatcherStatus::failed(
                    Some(config_path_str.clone()),
                    detail,
                ));
            }
            Some(WatcherMsg::Event(ev)) => {
                let relevance = classify_event(&ev, &plan);
                if relevance == EventRelevance::Ignore {
                    continue;
                }

                rearm_watches(
                    &mut watcher,
                    &mut active_dirs,
                    &mut plan,
                    &config_dir,
                    &config_file,
                    &config_path_str,
                    &mut last_active,
                    &on_status,
                );

                let should_schedule = match relevance {
                    EventRelevance::DirectConfigChange => true,
                    EventRelevance::DirOrAncestorChange => {
                        ConfigSnapshot::capture(&config_file) != last_settled
                    }
                    EventRelevance::Ignore => false,
                };

                if should_schedule {
                    pending_deadline = Some(Instant::now() + debounce);
                }
            }
            None => {
                // Debounce window settled.
                pending_deadline = None;
                rearm_watches(
                    &mut watcher,
                    &mut active_dirs,
                    &mut plan,
                    &config_dir,
                    &config_file,
                    &config_path_str,
                    &mut last_active,
                    &on_status,
                );
                last_settled = ConfigSnapshot::capture(&config_file);
                generation = generation.saturating_add(1);
                on_generation(generation);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use uuid::Uuid;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(label: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("pt-config-watch-{label}-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn wait_for_gen(counter: &Arc<AtomicU64>, expected: u64, timeout: Duration) -> u64 {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let cur = counter.load(Ordering::SeqCst);
            if cur >= expected {
                return cur;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        counter.load(Ordering::SeqCst)
    }

    #[test]
    fn watcher_coalesces_atomic_save_burst_and_ignores_unrelated_files() {
        let root = TempDir::new("atomic-burst");
        let cfg_dir = root.path().join("cfg");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, "provider: A\n").unwrap();

        let gens = Arc::new(AtomicU64::new(0));
        let gens_cb = Arc::clone(&gens);
        let _handle = ConfigWatcherHandle::start(
            cfg_dir.clone(),
            cfg_file.clone(),
            Duration::from_millis(60),
            move |g| {
                gens_cb.store(g, Ordering::SeqCst);
            },
            |_| {},
        )
        .expect("start watcher");

        std::fs::write(cfg_dir.join("unrelated.txt"), "hello").unwrap();
        std::thread::sleep(Duration::from_millis(150));
        assert_eq!(gens.load(Ordering::SeqCst), 0);

        for i in 0..4 {
            let tmp = cfg_dir.join(format!("config.yaml.tmp.{i}"));
            std::fs::write(&tmp, format!("provider: B{i}\n")).unwrap();
            std::fs::rename(&tmp, &cfg_file).unwrap();
            std::thread::sleep(Duration::from_millis(10));
        }
        let g1 = wait_for_gen(&gens, 1, Duration::from_secs(3));
        assert_eq!(g1, 1, "burst should coalesce to generation 1");
    }

    #[test]
    fn watcher_rearms_when_missing_config_dir_is_created() {
        let root = TempDir::new("missing-dir");
        let cfg_dir = root.path().join("nested").join("polytoken");
        let cfg_file = cfg_dir.join("config.yaml");

        let gens = Arc::new(AtomicU64::new(0));
        let gens_cb = Arc::clone(&gens);
        let _handle = ConfigWatcherHandle::start(
            cfg_dir.clone(),
            cfg_file.clone(),
            Duration::from_millis(40),
            move |g| {
                gens_cb.store(g, Ordering::SeqCst);
            },
            |_| {},
        )
        .expect("start watcher on ancestor");

        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::write(&cfg_file, "provider: A\n").unwrap();
        assert!(
            wait_for_gen(&gens, 1, Duration::from_secs(3)) >= 1,
            "creating config_dir and config.yaml should advance generation"
        );

        let before = gens.load(Ordering::SeqCst);
        std::fs::write(&cfg_file, "provider: B\n").unwrap();
        assert!(
            wait_for_gen(&gens, before + 1, Duration::from_secs(3)) > before,
            "subsequent edit after rearm should advance generation"
        );
    }

    #[test]
    fn watcher_rearms_on_same_path_config_dir_rename_and_recreate() {
        let root = TempDir::new("same-path-recreate");
        let cfg_dir = root.path().join("cfg");
        let backup_dir = root.path().join("cfg.bak");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, "provider: A\n").unwrap();

        let gens = Arc::new(AtomicU64::new(0));
        let gens_cb = Arc::clone(&gens);
        let _handle = ConfigWatcherHandle::start(
            cfg_dir.clone(),
            cfg_file.clone(),
            Duration::from_millis(40),
            move |g| {
                gens_cb.store(g, Ordering::SeqCst);
            },
            |_| {},
        )
        .expect("start watcher");

        // Rename config_dir away and recreate a brand-new directory at the exact same path.
        std::fs::rename(&cfg_dir, &backup_dir).unwrap();
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::write(&cfg_file, "provider: B\n").unwrap();
        let g1 = wait_for_gen(&gens, 1, Duration::from_secs(3));
        assert!(g1 >= 1, "recreating config_dir should advance generation");

        // A second independent config save inside the newly created inode MUST be detected!
        std::thread::sleep(Duration::from_millis(80));
        let before = gens.load(Ordering::SeqCst);
        let tmp = cfg_dir.join("config.yaml.tmp");
        std::fs::write(&tmp, "provider: C\n").unwrap();
        std::fs::rename(&tmp, &cfg_file).unwrap();
        let g2 = wait_for_gen(&gens, before + 1, Duration::from_secs(3));
        assert!(
            g2 > before,
            "second save inside recreated config_dir must be detected (got {g2}, expected > {before})"
        );
    }

    #[cfg(unix)]
    #[test]
    fn watcher_follows_symlink_target_edits_and_replacements() {
        use std::os::unix::fs::symlink;

        let root = TempDir::new("symlink");
        let cfg_dir = root.path().join("cfg");
        let targets_a = root.path().join("targets_a");
        let targets_b = root.path().join("targets_b");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&targets_a).unwrap();
        std::fs::create_dir_all(&targets_b).unwrap();

        let target_a = targets_a.join("real.yaml");
        let target_b = targets_b.join("real_b.yaml");
        std::fs::write(&target_a, "provider: A\n").unwrap();
        std::fs::write(&target_b, "provider: C\n").unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        symlink(&target_a, &cfg_file).unwrap();

        let gens = Arc::new(AtomicU64::new(0));
        let gens_cb = Arc::clone(&gens);
        let _handle = ConfigWatcherHandle::start(
            cfg_dir.clone(),
            cfg_file.clone(),
            Duration::from_millis(40),
            move |g| {
                gens_cb.store(g, Ordering::SeqCst);
            },
            |_| {},
        )
        .expect("start watcher");

        let tmp = targets_a.join("real.yaml.tmp");
        std::fs::write(&tmp, "provider: B\n").unwrap();
        std::fs::rename(&tmp, &target_a).unwrap();
        let g1 = wait_for_gen(&gens, 1, Duration::from_secs(3));
        assert!(g1 >= 1, "editing symlink target should advance generation");

        let tmp_link = cfg_dir.join("config.yaml.linktmp");
        symlink(&target_b, &tmp_link).unwrap();
        std::fs::rename(&tmp_link, &cfg_file).unwrap();
        let g2 = wait_for_gen(&gens, g1 + 1, Duration::from_secs(3));
        assert!(
            g2 > g1,
            "replacing symlink target should advance generation"
        );

        std::fs::write(&target_b, "provider: D\n").unwrap();
        let g3 = wait_for_gen(&gens, g2 + 1, Duration::from_secs(3));
        assert!(
            g3 > g2,
            "editing newly rearmed symlink target should advance generation"
        );
    }

    #[test]
    fn coordinator_generation_confirmation_and_retry_bounds() {
        let coord = AutoReloadCoordinator::new(ConfigWatcherStatus::disabled());
        let tok = coord.register_managed("local:s1", "s1".into(), Some(100), Some(8000), None, 0);
        coord.on_config_generation(1);
        assert_eq!(coord.dirty_generation_for("local:s1", tok), Some(1));
        assert_eq!(coord.current_generation(), 1);

        // Stale instance token must NOT confirm gen 1.
        assert!(!coord.confirm_generation_if_unchanged("local:s1", tok + 99, 1));
        assert_eq!(coord.dirty_generation_for("local:s1", tok), Some(1));

        // Newer edit arrives while gen 1 is in flight -> confirming gen 1 must NOT clear gen 2.
        coord.on_config_generation(2);
        assert!(coord.confirm_generation_if_unchanged("local:s1", tok, 1));
        assert_eq!(coord.dirty_generation_for("local:s1", tok), Some(2));

        // Confirming gen 2 clears dirty_generation.
        assert!(!coord.confirm_generation_if_unchanged("local:s1", tok, 2));
        assert_eq!(coord.dirty_generation_for("local:s1", tok), None);

        // Failed generation suppresses retries until gen 4 arrives.
        coord.on_config_generation(3);
        coord.mark_failed_generation("local:s1", tok, 3);
        let (due, any_pending, _, _) = coord.collect_due(tokio::time::Instant::now());
        assert!(due.is_empty());
        assert!(!any_pending);

        coord.on_config_generation(4);
        let (due, any_pending, _, _) = coord.collect_due(tokio::time::Instant::now());
        assert_eq!(due, vec![("local:s1".to_string(), tok)]);
        assert!(any_pending);

        // SchedulerHold is preserved during transient retry backoff and cleared on exhaustion.
        coord.set_pending_origin("local:s1", tok, PendingReloadOrigin::SchedulerHold);
        assert_eq!(
            coord.schedule_transient_retry("local:s1", tok + 1, 4),
            RetryOutcome::StaleInstance
        );
        assert_eq!(
            coord.schedule_transient_retry("local:s1", tok, 3),
            RetryOutcome::Superseded
        );
        for _ in 0..AUTO_RELOAD_MAX_TRANSIENT_RETRIES {
            assert_eq!(
                coord.schedule_transient_retry("local:s1", tok, 4),
                RetryOutcome::Scheduled
            );
            assert_eq!(
                coord.pending_origin("local:s1"),
                PendingReloadOrigin::SchedulerHold
            );
        }
        assert_eq!(
            coord.schedule_transient_retry("local:s1", tok, 4),
            RetryOutcome::Exhausted
        );
        assert_eq!(coord.pending_origin("local:s1"), PendingReloadOrigin::None);
        assert!(!coord.has_any_active_dirty());
    }
}

//! Automatic config reload coordination for app-managed daemon instances.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

pub use pt_bridge::ConfigWatcherStatus;
use tokio::sync::Notify;

pub const DEFAULT_QUEUED_RELOAD_TIMEOUT: Duration = Duration::from_secs(20);
pub const AUTO_RELOAD_MAX_TRANSIENT_RETRIES: u32 = 3;

/// Identity of an app-managed daemon instance (local or SSH) eligible for automatic config reload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ManagedDaemonInstance {
    pub host_id: String,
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
    /// Deduplication keys for unknown-wire diagnostics already emitted during auto-reload
    /// admission probes for this daemon instance, so retries do not spam identical events.
    pub emitted_probe_unknown_wire: HashSet<String>,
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
    host_generations: HashMap<String, u64>,
    host_fingerprints: HashMap<String, String>,
    next_instance_token: u64,
    entries: HashMap<String, ManagedDaemonEntry>,
}

/// Thread-safe coordinator owning BOTH app-managed daemon registrations (local & SSH) and
/// their per-host automatic reload scheduling state under a single authoritative mutex.
pub(crate) struct AutoReloadCoordinator {
    state: StdMutex<CoordinatorState>,
    watcher_statuses: StdMutex<HashMap<String, ConfigWatcherStatus>>,
    wake: Arc<Notify>,
}

impl AutoReloadCoordinator {
    pub fn new(initial_status: ConfigWatcherStatus) -> Self {
        let mut watcher_statuses = HashMap::new();
        watcher_statuses.insert("local".to_string(), initial_status);
        Self {
            state: StdMutex::new(CoordinatorState {
                host_generations: HashMap::new(),
                host_fingerprints: HashMap::new(),
                next_instance_token: 1,
                entries: HashMap::new(),
            }),
            watcher_statuses: StdMutex::new(watcher_statuses),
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
        self.watcher_status_for_host("local")
            .unwrap_or_else(ConfigWatcherStatus::disabled)
    }

    pub fn set_watcher_status(&self, status: ConfigWatcherStatus) {
        self.set_host_watcher_status("local", status);
    }

    pub fn watcher_status_for_host(&self, host_id: &str) -> Option<ConfigWatcherStatus> {
        self.watcher_statuses
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(host_id)
            .cloned()
    }

    pub fn set_host_watcher_status(&self, host_id: &str, status: ConfigWatcherStatus) {
        if let Ok(mut map) = self.watcher_statuses.lock() {
            map.insert(host_id.to_string(), status);
        }
    }

    #[allow(dead_code)]
    pub fn current_generation(&self) -> u64 {
        self.current_generation_for_host("local")
    }

    pub fn current_generation_for_host(&self, host_id: &str) -> u64 {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .host_generations
            .get(host_id)
            .copied()
            .unwrap_or(0)
    }

    /// Atomically registers a newly app-managed daemon instance under the single mutex,
    /// allocating a fresh monotonic `instance_token`, resetting any prior scheduling state, and
    /// marking it dirty immediately if a config generation settled on `host_id` after `gen_before_launch`.
    #[allow(clippy::too_many_arguments)]
    pub fn register_managed(
        &self,
        host_id: &str,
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
            let latest_for_host = state
                .host_generations
                .get(host_id)
                .copied()
                .unwrap_or(0);
            let dirty_generation =
                (latest_for_host > gen_before_launch).then_some(latest_for_host);
            state.entries.insert(
                session_key.to_string(),
                ManagedDaemonEntry {
                    instance: ManagedDaemonInstance {
                        host_id: host_id.to_string(),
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
                        emitted_probe_unknown_wire: HashSet::new(),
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

    /// Advances the local host's generation and marks ONLY currently registered managed local
    /// daemon instances dirty. Never touches SSH daemons.
    pub fn on_config_generation(&self, gen: u64) {
        self.on_config_generation_for_host("local", gen);
    }

    /// Advances `host_id`'s generation to at least `gen` and marks ONLY currently registered
    /// managed daemon instances belonging to `host_id` dirty. Never creates, resurrects,
    /// replaces, or touches entries belonging to any other host.
    pub fn on_config_generation_for_host(&self, host_id: &str, gen: u64) {
        let should_wake = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let slot = state
                .host_generations
                .entry(host_id.to_string())
                .or_insert(0);
            *slot = (*slot).max(gen);
            let effective_gen = *slot;
            let mut marked_any = false;
            for entry in state.entries.values_mut() {
                if entry.instance.host_id != host_id {
                    continue;
                }
                if entry
                    .schedule
                    .dirty_generation
                    .is_none_or(|cur| effective_gen > cur)
                {
                    entry.schedule.dirty_generation = Some(effective_gen);
                    entry.schedule.retry_count = 0;
                    entry.schedule.next_retry_at = None;
                    marked_any = true;
                }
            }
            marked_any
        };
        if should_wake {
            self.wake.notify_one();
        }
    }

    /// Handles a live remote `ConfigChanged` event for `host_id`: records the latest
    /// fingerprint (if supplied), increments `host_id`'s config generation, and marks ONLY
    /// managed daemons on `host_id` dirty.
    pub fn on_remote_config_changed(&self, host_id: &str, fingerprint: Option<&str>) -> u64 {
        let (next_gen, should_wake) = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(fp) = fingerprint {
                state
                    .host_fingerprints
                    .insert(host_id.to_string(), fp.to_string());
            }
            let slot = state
                .host_generations
                .entry(host_id.to_string())
                .or_insert(0);
            *slot = slot.saturating_add(1);
            let effective_gen = *slot;
            let mut marked_any = false;
            for entry in state.entries.values_mut() {
                if entry.instance.host_id != host_id {
                    continue;
                }
                entry.schedule.dirty_generation = Some(effective_gen);
                entry.schedule.retry_count = 0;
                entry.schedule.next_retry_at = None;
                marked_any = true;
            }
            (effective_gen, marked_any)
        };
        if should_wake {
            self.wake.notify_one();
        }
        next_gen
    }

    /// Observes a config fingerprint reported on initial connect or reconnect for `host_id`.
    ///
    /// - First observation establishes the baseline without triggering a reload (`false`).
    /// - Matching fingerprint on reconnect is a no-op (`false`).
    /// - Different fingerprint on reconnect catches offline edits: updates the stored
    ///   fingerprint, increments `host_id`'s generation, and marks ONLY `host_id`'s managed
    ///   daemons dirty (`true`).
    pub fn observe_host_fingerprint(&self, host_id: &str, fingerprint: &str) -> bool {
        let (changed, should_wake) = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match state.host_fingerprints.get(host_id) {
                None => {
                    state
                        .host_fingerprints
                        .insert(host_id.to_string(), fingerprint.to_string());
                    (false, false)
                }
                Some(prev) if prev == fingerprint => (false, false),
                Some(_) => {
                    state
                        .host_fingerprints
                        .insert(host_id.to_string(), fingerprint.to_string());
                    let slot = state
                        .host_generations
                        .entry(host_id.to_string())
                        .or_insert(0);
                    *slot = slot.saturating_add(1);
                    let effective_gen = *slot;
                    let mut marked_any = false;
                    for entry in state.entries.values_mut() {
                        if entry.instance.host_id != host_id {
                            continue;
                        }
                        entry.schedule.dirty_generation = Some(effective_gen);
                        entry.schedule.retry_count = 0;
                        entry.schedule.next_retry_at = None;
                        marked_any = true;
                    }
                    (true, marked_any)
                }
            }
        };
        if should_wake {
            self.wake.notify_one();
        }
        changed
    }

    /// Clears cached fingerprint and watcher status for a removed SSH host.
    pub fn clear_host_config_state(&self, host_id: &str) {
        if host_id == "local" {
            return;
        }
        if let Ok(mut state) = self.state.lock() {
            state.host_fingerprints.remove(host_id);
        }
        if let Ok(mut statuses) = self.watcher_statuses.lock() {
            statuses.remove(host_id);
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

    /// Records an unknown-wire diagnostic deduplication key observed during an auto-reload
    /// admission probe for `(session_key, expected_token)`. Returns `true` only when the
    /// instance is still current and this key has not yet been emitted for it.
    pub fn record_probe_unknown_wire(
        &self,
        session_key: &str,
        expected_token: u64,
        dedup_key: String,
    ) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        let Some(entry) = state.entries.get_mut(session_key) else {
            return false;
        };
        if entry.instance.instance_token != expected_token {
            return false;
        }
        entry.schedule.emitted_probe_unknown_wire.insert(dedup_key)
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


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coordinator_generation_confirmation_and_retry_bounds() {
        let coord = AutoReloadCoordinator::new(ConfigWatcherStatus::disabled());
        let tok = coord.register_managed(
            "local",
            "local:s1",
            "s1".into(),
            Some(100),
            Some(8000),
            None,
            0,
        );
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

    #[test]
    fn coordinator_isolates_generations_and_fingerprints_per_host() {
        let coord = AutoReloadCoordinator::new(ConfigWatcherStatus::disabled());
        let tok_local = coord.register_managed(
            "local",
            "local:s1",
            "s1".into(),
            Some(100),
            Some(8000),
            None,
            0,
        );
        let tok_a = coord.register_managed(
            "ssh:host-a",
            "ssh:host-a:s2",
            "s2".into(),
            Some(200),
            Some(8001),
            None,
            0,
        );
        let tok_b = coord.register_managed(
            "ssh:host-b",
            "ssh:host-b:s3",
            "s3".into(),
            Some(300),
            Some(8002),
            None,
            0,
        );

        // Baseline fingerprints do not trigger reloads.
        assert!(!coord.observe_host_fingerprint("ssh:host-a", "fp-a-1"));
        assert!(!coord.observe_host_fingerprint("ssh:host-b", "fp-b-1"));
        assert_eq!(coord.dirty_generation_for("local:s1", tok_local), None);
        assert_eq!(coord.dirty_generation_for("ssh:host-a:s2", tok_a), None);
        assert_eq!(coord.dirty_generation_for("ssh:host-b:s3", tok_b), None);

        // Editing Host A marks ONLY Host A dirty.
        let gen_a = coord.on_remote_config_changed("ssh:host-a", Some("fp-a-2"));
        assert_eq!(gen_a, 1);
        assert_eq!(coord.current_generation_for_host("ssh:host-a"), 1);
        assert_eq!(coord.current_generation_for_host("ssh:host-b"), 0);
        assert_eq!(coord.current_generation_for_host("local"), 0);
        assert_eq!(coord.dirty_generation_for("ssh:host-a:s2", tok_a), Some(1));
        assert_eq!(coord.dirty_generation_for("ssh:host-b:s3", tok_b), None);
        assert_eq!(coord.dirty_generation_for("local:s1", tok_local), None);

        // Reconnect with same fingerprint for Host A is a no-op.
        assert!(!coord.observe_host_fingerprint("ssh:host-a", "fp-a-2"));
        assert_eq!(coord.current_generation_for_host("ssh:host-a"), 1);

        // Offline edit on Host A caught via fingerprint mismatch on reconnect.
        assert!(coord.observe_host_fingerprint("ssh:host-a", "fp-a-3"));
        assert_eq!(coord.current_generation_for_host("ssh:host-a"), 2);
        assert_eq!(coord.dirty_generation_for("ssh:host-a:s2", tok_a), Some(2));
        assert_eq!(coord.dirty_generation_for("ssh:host-b:s3", tok_b), None);
        assert_eq!(coord.dirty_generation_for("local:s1", tok_local), None);

        // Editing local config marks ONLY local dirty.
        coord.on_config_generation(1);
        assert_eq!(coord.dirty_generation_for("local:s1", tok_local), Some(1));
        assert_eq!(coord.dirty_generation_for("ssh:host-a:s2", tok_a), Some(2));
        assert_eq!(coord.dirty_generation_for("ssh:host-b:s3", tok_b), None);
    }
}

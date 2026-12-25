//! Automatic config reload coordination for app-managed daemon instances.

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

pub use pt_bridge::ConfigWatcherStatus;
use tokio::sync::Notify;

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


#[cfg(test)]
mod tests {
    use super::*;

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

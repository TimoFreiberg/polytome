//! Unified, turn-identity-keyed session activity state machine (`SessionActivityMachine`).
//!
//! Shared by both the subscribed path (`SessionReducer`) and the background poller (`pt-core`)
//! so turn lifecycle, unread state, and typed error domains follow identical transition rules.

use std::collections::{HashMap, HashSet};

use pt_bridge::{
    ReadState, SessionActivitySummary, SessionErrorDomain, SessionErrorDomains, TurnResult,
    WaitingInterrogativeSummary,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Normalized terminal outcome class for a turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnOutcomeClass {
    Completed,
    Cancelled,
    Failed { message: String },
}

/// Classify a wire `TurnOutcomeV1.outcome` string (and optional detail) into a `TurnOutcomeClass`.
pub fn classify_turn_outcome(outcome: &str, detail: Option<&str>) -> TurnOutcomeClass {
    match outcome.to_ascii_lowercase().as_str() {
        "completed" | "succeeded" | "success" | "ok" => TurnOutcomeClass::Completed,
        "cancelled" | "canceled" | "interrupted" | "superseded" => TurnOutcomeClass::Cancelled,
        _ => {
            let message = detail
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("Turn {outcome}"));
            TurnOutcomeClass::Failed { message }
        }
    }
}

/// Returns `true` when a failure message is only a generic outcome label (such as
/// `"errored"` or `"Turn failed"`) with no specific error detail.
pub fn is_generic_turn_failure_message(message: &str) -> bool {
    matches!(
        message.trim().to_ascii_lowercase().as_str(),
        "" | "error" | "errored" | "failed" | "turn error" | "turn errored" | "turn failed"
    )
}

/// Extract a short human-readable summary from `SessionStateSnapshot.systemic_failure`.
pub fn summarize_systemic_failure(value: &Value) -> Option<String> {
    if value.is_null() {
        return None;
    }
    if let Some(s) = value.as_str() {
        let trimmed = s.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_string());
    }
    let map = value.as_object()?;
    if map.is_empty() {
        return None;
    }
    if map.contains_key("revision") && !map.contains_key("message") && !map.contains_key("error") {
        return map
            .get("reason")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
    }
    for key in ["reason", "message", "summary", "error", "kind"] {
        if let Some(s) = map.get(key).and_then(Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Input events to the unified session activity state machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ActivityTransition {
    /// Seed initial state from a full baseline snapshot (or initial background poll).
    /// Historical turns are recorded as already finalized so replaying them never marks unread.
    /// `notification_count` is intentionally excluded and never affects unread state.
    SeedBaseline {
        finalized_turn_ids: Vec<String>,
        active_turn_id: Option<String>,
        anonymous_turn_in_flight: bool,
        systemic_error: Option<String>,
    },
    /// Reconcile live activity state against a fresh baseline snapshot during resync.
    /// Confirmed outcomes are applied to previously tracked active/pending turns (and any
    /// unfinalized turns that finished while disconnected) BEFORE finalizing remaining
    /// historical turns. Transient resync/history/jobs errors are cleared while existing
    /// turn errors and acknowledgements are preserved unless retired by a newer turn or outcome.
    ReconcileBaseline {
        finalized_turn_ids: Vec<String>,
        confirmed_outcomes: Vec<(String, TurnOutcomeClass)>,
        active_turn_id: Option<String>,
        anonymous_turn_in_flight: bool,
        systemic_error: Option<String>,
    },
    /// A new turn started with the given `turn_id` / `prompt_id`.
    /// Retires previous turn's error; sets active in-flight turn.
    TurnStarted { turn_id: String },
    /// An in-flight turn was observed without an identifiable `turn_id` / `prompt_id`.
    AnonymousTurnStarted,
    /// A turn reached a confirmed terminal outcome (completed, cancelled, or failed).
    /// Keyed by `turn_id`: older or duplicate outcomes are ignored.
    TurnOutcome {
        turn_id: String,
        outcome: TurnOutcomeClass,
    },
    /// A non-terminal turn error (e.g. `ModelError`) scoped to a turn identity.
    /// Rejects errors belonging to finalized or superseded prompts, applying only when
    /// `turn_id` matches the active/pending turn or is untargeted while active.
    TurnError {
        turn_id: Option<String>,
        message: String,
    },
    /// The active turn disappeared from live/polled state before its terminal outcome was visible.
    /// Keeps the turn pending without inferring success so the caller retries without advancing
    /// the history cursor.
    TurnDisappearedWithoutOutcome,
    /// Set or clear an error in a specific typed error domain.
    /// Never uses string-prefix matching and never clobbers another domain's error.
    SetDomainError {
        domain: SessionErrorDomain,
        message: Option<String>,
    },
    /// Explicit operator action to mark/unmark unread state (`set_session_unread`).
    SetUnread { unread: bool },
}

/// The core owns the durable record. Pollers and subscribers use this same
/// reducer locally, forwarding only terminal outcomes to that record.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionReadState {
    revision: u64,
    state: ReadState,
    outcome: Option<(String, TurnResult)>,
}

impl SessionReadState {
    pub fn set_unread(&mut self, unread: bool) {
        self.state = if unread { ReadState::Manual } else { ReadState::Read };
        self.revision += 1;
    }

    pub fn observe(&mut self, outcome: &(String, TurnResult)) -> bool {
        if self.outcome.as_ref() == Some(outcome) {
            return false;
        }
        let correction = self.outcome.as_ref().is_some_and(|(id, _)| id == &outcome.0);
        // An unrelated cancellation must not mask a completion in the same poll.
        if outcome.1 == TurnResult::Cancelled && !correction {
            return false;
        }
        self.outcome = Some(outcome.clone());
        // A reminder survives even a completion in the focused session.
        if self.state != ReadState::Manual {
            self.state = match outcome.1 {
                TurnResult::Completed => ReadState::Completion,
                TurnResult::Failed => ReadState::Error,
                TurnResult::Cancelled => ReadState::Read,
            };
        }
        self.revision += 1;
        true
    }

    pub fn project(&self, activity: &mut SessionActivitySummary) {
        activity.read_state = self.state;
        activity.read_revision = self.revision;
        activity.last_completed_turn_id = self
            .outcome
            .as_ref()
            .filter(|(_, result)| *result == TurnResult::Completed)
            .map(|(id, _)| id.clone());
        activity.unread_completion = matches!(self.state, ReadState::Completion | ReadState::Manual);
        activity.unread_error = self.state == ReadState::Error;
    }
}

/// Unified session activity state machine keyed by turn identity.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SessionActivityMachine {
    active_turn_id: Option<String>,
    anonymous_turn_in_flight: bool,
    pending_outcome_turn_id: Option<String>,
    pending_outcome_anonymous: bool,
    cancel_requested: bool,
    next_turn_seq: u64,
    turn_order: HashMap<String, u64>,
    latest_turn_seq: Option<u64>,
    finalized_turns: HashSet<String>,
    inferred_finalized_turns: HashMap<String, TurnOutcomeClass>,
    non_success_turn_outcomes: HashMap<String, TurnOutcomeClass>,
    outcome_revision: u64,
    read: SessionReadState,
    acknowledged_error: Option<String>,
    errors: SessionErrorDomains,
    turn_error_turn_id: Option<String>,
}

impl SessionActivityMachine {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn apply(&mut self, transition: ActivityTransition) -> bool {
        apply_activity_transition(self, transition)
    }

    /// True when a turn is actively in-flight OR awaiting outcome confirmation.
    /// Remains true even when an error is present in any error domain.
    pub fn turn_in_flight(&self) -> bool {
        self.active_turn_id.is_some()
            || self.anonymous_turn_in_flight
            || self.pending_outcome_turn_id.is_some()
            || self.pending_outcome_anonymous
    }

    pub fn active_turn_id(&self) -> Option<&str> {
        self.active_turn_id.as_deref()
    }

    pub fn pending_outcome_turn_id(&self) -> Option<&str> {
        self.pending_outcome_turn_id.as_deref()
    }

    /// True when an active turn disappeared before its outcome was visible.
    /// Pollers must retry fetching history without advancing their history cursor while true.
    pub fn is_outcome_pending(&self) -> bool {
        self.pending_outcome_turn_id.is_some() || self.pending_outcome_anonymous
    }

    /// True when an anonymous (id-less) turn is either actively in-flight or awaiting outcome
    /// confirmation.
    pub fn has_anonymous_activity(&self) -> bool {
        self.anonymous_turn_in_flight || self.pending_outcome_anonymous
    }

    pub fn is_turn_finalized(&self, turn_id: &str) -> bool {
        self.finalized_turns.contains(turn_id)
    }

    pub fn finalized_turns(&self) -> &HashSet<String> {
        &self.finalized_turns
    }

    pub fn outcome_revision(&self) -> u64 {
        self.outcome_revision
    }

    pub fn non_success_turn_outcome(&self, turn_id: &str) -> Option<&TurnOutcomeClass> {
        self.non_success_turn_outcomes.get(turn_id)
    }

    /// Return the currently recorded turn error message if it belongs to `turn_id`.
    pub fn turn_error_for(&self, turn_id: &str) -> Option<&str> {
        if self.turn_error_turn_id.as_deref() == Some(turn_id) {
            self.errors.turn.as_deref()
        } else {
            None
        }
    }

    fn resolve_failed_outcome(
        &self,
        turn_id: &str,
        outcome: TurnOutcomeClass,
        had_anonymous_activity: bool,
    ) -> TurnOutcomeClass {
        match outcome {
            TurnOutcomeClass::Failed { message } if is_generic_turn_failure_message(&message) => {
                let same_turn = self.turn_error_turn_id.as_deref() == Some(turn_id)
                    || (self.turn_error_turn_id.is_none() && had_anonymous_activity);
                if same_turn {
                    if let Some(existing) = self
                        .errors
                        .turn
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && !is_generic_turn_failure_message(s))
                    {
                        return TurnOutcomeClass::Failed {
                            message: existing.to_string(),
                        };
                    }
                }
                TurnOutcomeClass::Failed { message }
            }
            other => other,
        }
    }

    pub fn record_non_success_outcome(&mut self, turn_id: &str, outcome: TurnOutcomeClass) {
        if turn_id.is_empty() {
            return;
        }
        match outcome {
            TurnOutcomeClass::Completed => {
                self.non_success_turn_outcomes.remove(turn_id);
            }
            TurnOutcomeClass::Cancelled | TurnOutcomeClass::Failed { .. } => {
                self.non_success_turn_outcomes
                    .insert(turn_id.to_string(), outcome);
            }
        }
    }

    pub fn clear_non_success_outcome(&mut self, turn_id: &str) {
        self.non_success_turn_outcomes.remove(turn_id);
    }

    pub fn clear_non_success_outcomes(&mut self) {
        self.non_success_turn_outcomes.clear();
    }

    pub fn retain_non_success_outcomes<F>(&mut self, mut f: F)
    where
        F: FnMut(&str) -> bool,
    {
        self.non_success_turn_outcomes.retain(|id, _| f(id));
    }

    /// Shared predicate for whether `turn_id` is already finalized in a baseline: either confirmed
    /// by a `TurnOutcomeV1` in the fetched history or previously finalized in this machine.
    pub fn is_turn_finalized_in_baseline(
        &self,
        turn_id: &str,
        confirmed_outcome_ids: &HashSet<&str>,
    ) -> bool {
        confirmed_outcome_ids.contains(turn_id) || self.finalized_turns.contains(turn_id)
    }

    pub fn record_cancellation(&mut self, prompt_id: Option<&str>) {
        let tracked = self.active_turn_id().or(self.pending_outcome_turn_id());
        if self.turn_in_flight() && (prompt_id.is_none() || tracked.is_none() || prompt_id == tracked) {
            self.cancel_requested = true;
        }
    }

    /// Call only after both live snapshots report idle and the entire history
    /// checkpoint has been replayed. Polytoken can keep the outcome private.
    pub fn finalize_idle_turn(&mut self) -> Option<TurnOutcomeClass> {
        if !self.turn_in_flight() {
            return None;
        }
        let outcome = if let Some(message) = self.errors.turn.clone() {
            TurnOutcomeClass::Failed { message }
        } else if self.cancel_requested {
            TurnOutcomeClass::Cancelled
        } else {
            TurnOutcomeClass::Completed
        };
        let turn_id = self.active_turn_id.take().or(self.pending_outcome_turn_id.take());
        if let Some(id) = turn_id.clone() {
            self.finalized_turns.insert(id.clone());
            self.inferred_finalized_turns.insert(id.clone(), outcome.clone());
            self.record_non_success_outcome(&id, outcome.clone());
        }
        self.anonymous_turn_in_flight = false;
        self.pending_outcome_anonymous = false;
        self.finish_turn(
            turn_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            outcome.clone(),
        );
        Some(outcome)
    }

    fn finish_turn(&mut self, turn_id: String, outcome: TurnOutcomeClass) {
        let result = match outcome {
            TurnOutcomeClass::Completed => TurnResult::Completed,
            TurnOutcomeClass::Failed { .. } => TurnResult::Failed,
            TurnOutcomeClass::Cancelled => TurnResult::Cancelled,
        };
        self.read.observe(&(turn_id.clone(), result));
        self.outcome_revision = self.outcome_revision.saturating_add(1);
        self.cancel_requested = false;
        match outcome {
            TurnOutcomeClass::Completed | TurnOutcomeClass::Cancelled => {
                self.errors.clear(SessionErrorDomain::Turn);
                self.turn_error_turn_id = None;
                if self.errors.primary_error().is_none() {
                    self.acknowledged_error = None;
                }
            }
            TurnOutcomeClass::Failed { message } => {
                let msg = if is_generic_turn_failure_message(&message)
                    && self.turn_error_turn_id.as_deref() == Some(turn_id.as_str())
                {
                    self.errors
                        .turn
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && !is_generic_turn_failure_message(s))
                        .map(str::to_string)
                        .unwrap_or_else(|| {
                            if message.trim().is_empty() {
                                "Turn failed".to_string()
                            } else {
                                message
                            }
                        })
                } else if message.trim().is_empty() {
                    "Turn failed".to_string()
                } else {
                    message
                };
                self.errors.set(SessionErrorDomain::Turn, Some(msg));
                self.turn_error_turn_id = Some(turn_id);
                self.acknowledged_error = None;
            }
        }
    }

    /// Reconcile the local projection only if no turn finished between taking
    /// the summary and committing it in the fleet.
    pub fn sync_read_state(&mut self, activity: &SessionActivitySummary) {
        if self.read.outcome != activity.last_outcome {
            return;
        }
        self.read.state = activity.read_state;
        self.read.revision = activity.read_revision;
        self.acknowledged_error = if self.read.state == ReadState::Read {
            self.errors.primary_error()
        } else {
            None
        };
    }

    pub fn unread_completion(&self) -> bool {
        matches!(self.read.state, ReadState::Completion | ReadState::Manual)
    }

    pub fn unread_error(&self) -> bool {
        self.read.state == ReadState::Error
    }

    pub fn discreet_error(&self) -> Option<String> {
        self.errors.primary_error()
    }

    pub fn error_domains(&self) -> &SessionErrorDomains {
        &self.errors
    }

    pub fn acknowledged_error(&self) -> Option<&str> {
        self.acknowledged_error.as_deref()
    }

    /// Project the machine's current state into the backward-compatible bridge DTO.
    pub fn summary(
        &self,
        active_job_count: u32,
        active_service_count: u32,
        waiting_interrogative: Option<WaitingInterrogativeSummary>,
    ) -> SessionActivitySummary {
        let turn_in_flight = self.turn_in_flight();
        let discreet_error = self.errors.primary_error();
        let mut summary = SessionActivitySummary {
            turn_in_flight,
            active_job_count,
            active_service_count,
            waiting_interrogative,
            last_outcome: self.read.outcome.clone(),
            discreet_error,
            error_domains: self.errors.clone(),
            ..Default::default()
        };
        self.read.project(&mut summary);
        summary
    }

    fn register_turn(&mut self, turn_id: &str) -> u64 {
        if let Some(&seq) = self.turn_order.get(turn_id) {
            self.latest_turn_seq = Some(self.latest_turn_seq.map_or(seq, |prev| prev.max(seq)));
            return seq;
        }
        let seq = self.next_turn_seq;
        self.next_turn_seq = self.next_turn_seq.saturating_add(1);
        self.turn_order.insert(turn_id.to_string(), seq);
        self.latest_turn_seq = Some(self.latest_turn_seq.map_or(seq, |prev| prev.max(seq)));
        seq
    }

    fn is_strictly_older_turn(&self, turn_id: &str) -> bool {
        match (self.turn_order.get(turn_id), self.latest_turn_seq) {
            (Some(&seq), Some(latest)) => seq < latest,
            _ => false,
        }
    }

    fn reconcile_acknowledgement(&mut self) {
        if self.acknowledged_error != self.errors.primary_error() {
            self.acknowledged_error = None;
        }
    }
}

/// Apply one transition to `SessionActivityMachine`. Returns `true` if observable activity state
/// changed.
pub fn apply_activity_transition(
    machine: &mut SessionActivityMachine,
    transition: ActivityTransition,
) -> bool {
    let before = machine.clone();

    match transition {
        ActivityTransition::SeedBaseline {
            finalized_turn_ids,
            active_turn_id,
            anonymous_turn_in_flight,
            systemic_error,
        } => {
            machine.active_turn_id = None;
            machine.anonymous_turn_in_flight = false;
            machine.pending_outcome_turn_id = None;
            machine.pending_outcome_anonymous = false;
            machine.cancel_requested = false;
            machine.inferred_finalized_turns.clear();
            machine.non_success_turn_outcomes.clear();
            machine.errors.turn = None;
            machine.turn_error_turn_id = None;
            machine.errors.history = None;
            machine.errors.jobs = None;
            machine.errors.resync = None;
            machine.errors.systemic = None;

            for id in finalized_turn_ids {
                if !id.is_empty() {
                    machine.register_turn(&id);
                    machine.finalized_turns.insert(id);
                }
            }

            if let Some(turn_id) = active_turn_id.filter(|id| !id.is_empty()) {
                machine.register_turn(&turn_id);
                machine.finalized_turns.remove(&turn_id);
                machine.active_turn_id = Some(turn_id);
                machine.acknowledged_error = None;
            } else if anonymous_turn_in_flight {
                machine.anonymous_turn_in_flight = true;
                machine.acknowledged_error = None;
            }

            machine
                .errors
                .set(SessionErrorDomain::Systemic, systemic_error);
            machine.reconcile_acknowledgement();
        }

        ActivityTransition::ReconcileBaseline {
            finalized_turn_ids,
            confirmed_outcomes,
            active_turn_id,
            anonymous_turn_in_flight,
            systemic_error,
        } => {
            let active_turn_id = active_turn_id.filter(|id| !id.is_empty());
            let confirmed_outcome_ids: HashSet<&str> = confirmed_outcomes
                .iter()
                .map(|(id, _)| id.as_str())
                .collect();
            let active_turn_already_finalized = active_turn_id
                .as_deref()
                .is_some_and(|id| machine.is_turn_finalized_in_baseline(id, &confirmed_outcome_ids));
            let effective_active_turn_id = if active_turn_already_finalized {
                None
            } else {
                active_turn_id
            };
            let effective_anonymous_in_flight =
                anonymous_turn_in_flight && !active_turn_already_finalized;

            // A successful baseline reload clears transient fetch/resync errors while preserving
            // any existing turn error unless retired below by a new turn or terminal outcome.
            machine.errors.clear(SessionErrorDomain::Resync);
            machine.errors.clear(SessionErrorDomain::History);
            machine.errors.clear(SessionErrorDomain::Jobs);

            // If a previously active turn is no longer active and has no outcome of its own,
            // do not let it block newer confirmed outcomes that completed while disconnected.
            if let Some(prev_active) = machine.active_turn_id.as_deref() {
                let prev_still_active =
                    effective_active_turn_id.as_deref() == Some(prev_active);
                let prev_has_outcome = confirmed_outcomes
                    .iter()
                    .any(|(id, _)| id == prev_active);
                let other_unfinalized_outcome = confirmed_outcomes.iter().any(|(id, _)| {
                    id != prev_active
                        && !machine.finalized_turns.contains(id)
                        && !machine.is_strictly_older_turn(id)
                });
                if !prev_still_active && !prev_has_outcome && other_unfinalized_outcome {
                    machine.active_turn_id = None;
                    machine.pending_outcome_turn_id = None;
                }
            }

            // Reconcile confirmed outcomes BEFORE finalizing remaining historical turns so
            // tracked turns that finished during disconnect mark unread completion or error.
            for (turn_id, outcome) in confirmed_outcomes {
                let _ = apply_activity_transition(
                    machine,
                    ActivityTransition::TurnOutcome { turn_id, outcome },
                );
            }

            if let Some(turn_id) = effective_active_turn_id {
                if machine.active_turn_id.as_deref() == Some(turn_id.as_str())
                    || machine.pending_outcome_turn_id.as_deref() == Some(turn_id.as_str())
                {
                    machine.active_turn_id = Some(turn_id);
                    machine.pending_outcome_turn_id = None;
                    machine.pending_outcome_anonymous = false;
                    machine.anonymous_turn_in_flight = false;
                } else if !machine.finalized_turns.contains(&turn_id)
                    && !machine.is_strictly_older_turn(&turn_id)
                {
                    machine.register_turn(&turn_id);
                    machine.active_turn_id = Some(turn_id);
                    machine.anonymous_turn_in_flight = false;
                    machine.pending_outcome_turn_id = None;
                    machine.pending_outcome_anonymous = false;
                    machine.cancel_requested = false;
                    machine.inferred_finalized_turns.clear();
                    machine.errors.clear(SessionErrorDomain::Turn);
                    machine.turn_error_turn_id = None;
                    machine.acknowledged_error = None;
                }
            } else if effective_anonymous_in_flight {
                if machine.active_turn_id.is_none()
                    && !machine.anonymous_turn_in_flight
                    && machine.pending_outcome_turn_id.is_none()
                    && !machine.pending_outcome_anonymous
                {
                    machine.anonymous_turn_in_flight = true;
                    machine.cancel_requested = false;
                    machine.inferred_finalized_turns.clear();
                    machine.errors.clear(SessionErrorDomain::Turn);
                    machine.turn_error_turn_id = None;
                    machine.acknowledged_error = None;
                } else {
                    machine.active_turn_id = None;
                    machine.anonymous_turn_in_flight = true;
                    machine.pending_outcome_turn_id = None;
                    machine.pending_outcome_anonymous = false;
                }
            } else {
                let had_anonymous =
                    machine.anonymous_turn_in_flight || machine.pending_outcome_anonymous;
                if let Some(prev_active) = machine.active_turn_id.take() {
                    if !machine.finalized_turns.contains(&prev_active)
                        && !machine.is_strictly_older_turn(&prev_active)
                    {
                        machine.pending_outcome_turn_id = Some(prev_active);
                    }
                }
                if let Some(prev_pending) = machine.pending_outcome_turn_id.as_deref() {
                    if machine.finalized_turns.contains(prev_pending)
                        || machine.is_strictly_older_turn(prev_pending)
                    {
                        machine.pending_outcome_turn_id = None;
                    }
                }
                machine.anonymous_turn_in_flight = false;
                machine.pending_outcome_anonymous =
                    had_anonymous && machine.pending_outcome_turn_id.is_none();
            }

            for id in finalized_turn_ids {
                if !id.is_empty()
                    && !machine.pending_outcome_anonymous
                    && machine.active_turn_id.as_deref() != Some(id.as_str())
                    && machine.pending_outcome_turn_id.as_deref() != Some(id.as_str())
                {
                    machine.finalized_turns.insert(id);
                }
            }

            machine
                .errors
                .set(SessionErrorDomain::Systemic, systemic_error);
            machine.reconcile_acknowledgement();
        }

        ActivityTransition::TurnStarted { turn_id } => {
            if turn_id.is_empty() {
                return false;
            }
            if machine.active_turn_id.as_deref() == Some(turn_id.as_str())
                || machine.pending_outcome_turn_id.as_deref() == Some(turn_id.as_str())
            {
                machine.active_turn_id = Some(turn_id);
                machine.pending_outcome_turn_id = None;
                machine.pending_outcome_anonymous = false;
                machine.anonymous_turn_in_flight = false;
                return *machine != before;
            }
            if machine.finalized_turns.contains(&turn_id)
                || machine.is_strictly_older_turn(&turn_id)
            {
                return false;
            }
            let identifying_anonymous = machine.has_anonymous_activity();
            machine.register_turn(&turn_id);
            machine.active_turn_id = Some(turn_id.clone());
            machine.anonymous_turn_in_flight = false;
            machine.pending_outcome_turn_id = None;
            machine.pending_outcome_anonymous = false;
            if identifying_anonymous {
                if machine.turn_error_turn_id.is_none() && machine.errors.turn.is_some() {
                    machine.turn_error_turn_id = Some(turn_id);
                }
                return *machine != before;
            }
            machine.cancel_requested = false;
            machine.inferred_finalized_turns.clear();
            // New turn retires ONLY the previous turn's error;
            // non-turn error domains (history, jobs, resync, systemic) are preserved.
            machine.errors.clear(SessionErrorDomain::Turn);
            machine.turn_error_turn_id = None;
            machine.acknowledged_error = None;
        }

        ActivityTransition::AnonymousTurnStarted => {
            if machine.active_turn_id.is_some() || machine.anonymous_turn_in_flight {
                machine.pending_outcome_anonymous = false;
                return *machine != before;
            }
            machine.cancel_requested = false;
            machine.inferred_finalized_turns.clear();
            machine.anonymous_turn_in_flight = true;
            machine.pending_outcome_turn_id = None;
            machine.pending_outcome_anonymous = false;
            machine.errors.clear(SessionErrorDomain::Turn);
            machine.turn_error_turn_id = None;
            machine.acknowledged_error = None;
        }

        ActivityTransition::TurnOutcome { turn_id, outcome } => {
            if turn_id.is_empty() {
                return false;
            }
            // Allow a single authoritative outcome to promote or correct an inferred
            // outcome for the same non-superseded turn without double-notifying.
            if let Some(inferred_outcome) = machine.inferred_finalized_turns.remove(&turn_id) {
                if machine.is_strictly_older_turn(&turn_id) || machine.turn_in_flight() {
                    return false;
                }
                let resolved = machine.resolve_failed_outcome(&turn_id, outcome, false);
                machine.record_non_success_outcome(&turn_id, resolved.clone());
                if inferred_outcome != resolved {
                    machine.finish_turn(turn_id, resolved);
                    return true;
                }
                return false;
            }
            // Ignore duplicate outcomes for already-finalized turns.
            if machine.finalized_turns.contains(&turn_id) {
                return false;
            }
            // Ignore outcomes for strictly older turns.
            if machine.is_strictly_older_turn(&turn_id) {
                machine.finalized_turns.insert(turn_id);
                return false;
            }
            // If a different turn is currently active, ignore outcomes for other turns.
            if machine
                .active_turn_id
                .as_deref()
                .is_some_and(|active| active != turn_id.as_str())
            {
                machine.finalized_turns.insert(turn_id);
                return false;
            }

            let had_anonymous = machine.has_anonymous_activity();
            let outcome = machine.resolve_failed_outcome(&turn_id, outcome, had_anonymous);

            machine.register_turn(&turn_id);
            machine.finalized_turns.insert(turn_id.clone());
            if machine.active_turn_id.as_deref() == Some(turn_id.as_str()) {
                machine.active_turn_id = None;
            }
            if machine.pending_outcome_turn_id.as_deref() == Some(turn_id.as_str())
                || machine
                    .pending_outcome_turn_id
                    .as_deref()
                    .is_some_and(|pending| machine.is_strictly_older_turn(pending))
            {
                machine.pending_outcome_turn_id = None;
            }
            machine.anonymous_turn_in_flight = false;
            machine.pending_outcome_anonymous = false;

            machine.record_non_success_outcome(&turn_id, outcome.clone());
            machine.finish_turn(turn_id, outcome);
        }

        ActivityTransition::TurnError { turn_id, message } => {
            let resolved_turn_id = match turn_id.filter(|id| !id.is_empty()) {
                Some(id) => {
                    if machine.finalized_turns.contains(&id)
                        || machine.is_strictly_older_turn(&id)
                    {
                        return false;
                    }
                    let matches_active_or_pending =
                        machine.active_turn_id.as_deref() == Some(id.as_str())
                            || machine.pending_outcome_turn_id.as_deref() == Some(id.as_str())
                            || (machine.active_turn_id.is_none()
                                && machine.pending_outcome_turn_id.is_none()
                                && (machine.anonymous_turn_in_flight
                                    || machine.pending_outcome_anonymous));
                    if !matches_active_or_pending {
                        return false;
                    }
                    Some(id)
                }
                None => {
                    if !machine.turn_in_flight() {
                        return false;
                    }
                    machine
                        .active_turn_id
                        .clone()
                        .or_else(|| machine.pending_outcome_turn_id.clone())
                }
            };
            machine.errors.set(SessionErrorDomain::Turn, Some(message));
            machine.turn_error_turn_id = resolved_turn_id;
            machine.reconcile_acknowledgement();
        }

        ActivityTransition::TurnDisappearedWithoutOutcome => {
            if let Some(active_id) = machine.active_turn_id.clone() {
                if !machine.finalized_turns.contains(&active_id) {
                    machine.pending_outcome_turn_id = Some(active_id);
                }
            } else if machine.anonymous_turn_in_flight {
                machine.pending_outcome_anonymous = true;
            }
        }

        ActivityTransition::SetDomainError { domain, message } => {
            if domain == SessionErrorDomain::Turn {
                machine.turn_error_turn_id = if message.is_some() {
                    machine
                        .active_turn_id
                        .clone()
                        .or_else(|| machine.pending_outcome_turn_id.clone())
                } else {
                    None
                };
            }
            machine.errors.set(domain, message);
            machine.reconcile_acknowledgement();
        }

        ActivityTransition::SetUnread { unread } => {
            machine.read.set_unread(unread);
            if !unread {
                machine.acknowledged_error = machine.errors.primary_error();
            }
        }
    }

    *machine != before
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manual_reminder_survives_activity_and_duplicate_outcomes() {
        let mut machine = SessionActivityMachine::new();
        machine.apply(ActivityTransition::SetUnread { unread: true });
        machine.apply(ActivityTransition::TurnStarted { turn_id: "one".into() });
        assert!(machine.summary(1, 0, None).unread_completion);
        let finish = || ActivityTransition::TurnOutcome {
            turn_id: "one".into(), outcome: TurnOutcomeClass::Completed,
        };
        machine.apply(finish());
        assert_eq!(machine.summary(0, 0, None).read_state, pt_bridge::ReadState::Manual);
        machine.apply(ActivityTransition::SetUnread { unread: false });
        machine.apply(finish());
        assert_eq!(machine.outcome_revision(), 1);
        assert_eq!(machine.summary(0, 0, None).read_state, pt_bridge::ReadState::Read);
    }

    #[test]
    fn anonymous_private_outcome_is_finalized_once() {
        let mut machine = SessionActivityMachine::new();
        assert_eq!(machine.finalize_idle_turn(), None);
        machine.apply(ActivityTransition::AnonymousTurnStarted);
        machine.apply(ActivityTransition::TurnDisappearedWithoutOutcome);
        assert_eq!(machine.finalize_idle_turn(), Some(TurnOutcomeClass::Completed));
        assert!(machine.unread_completion());
        assert!(!machine.has_anonymous_activity());
        machine.apply(ActivityTransition::SetUnread { unread: false });
        assert_eq!(machine.finalize_idle_turn(), None);
        assert!(!machine.unread_completion());
    }

    #[test]
    fn new_turn_retires_turn_error_but_preserves_unread_and_other_domains() {
        let mut m = SessionActivityMachine::new();
        m.apply(ActivityTransition::TurnStarted {
            turn_id: "t1".into(),
        });
        m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Failed {
                message: "Tool boom".into(),
            },
        });
        m.apply(ActivityTransition::SetDomainError {
            domain: SessionErrorDomain::Jobs,
            message: Some("jobs refresh failed: timeout".into()),
        });
        assert!(m.unread_error());
        assert_eq!(m.error_domains().turn.as_deref(), Some("Tool boom"));
        assert_eq!(
            m.error_domains().jobs.as_deref(),
            Some("jobs refresh failed: timeout")
        );

        // Starting a new turn retires turn error, keeps unread, jobs error and working status.
        m.apply(ActivityTransition::TurnStarted {
            turn_id: "t2".into(),
        });
        let s = m.summary(0, 0, None);
        assert!(s.turn_in_flight);
        assert!(!s.unread_completion);
        assert!(s.unread_error);
        assert_eq!(s.error_domains.turn, None);
        assert_eq!(
            s.error_domains.jobs.as_deref(),
            Some("jobs refresh failed: timeout")
        );
        assert_eq!(
            s.discreet_error.as_deref(),
            Some("jobs refresh failed: timeout")
        );
    }

    #[test]
    fn confirmed_completion_marks_unread_once_and_duplicate_or_older_outcomes_ignored() {
        let mut m = SessionActivityMachine::new();
        m.apply(ActivityTransition::TurnStarted {
            turn_id: "t1".into(),
        });
        m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Completed,
        });
        assert!(m.unread_completion());
        assert!(!m.turn_in_flight());

        // Operator clears unread; duplicate completion for t1 must NOT re-mark unread.
        m.apply(ActivityTransition::SetUnread { unread: false });
        assert!(!m.unread_completion());
        assert!(!m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Completed,
        }));
        assert!(!m.unread_completion());

        // Start t2; late outcome for older t1 (or unknown t0) must be ignored.
        m.apply(ActivityTransition::TurnStarted {
            turn_id: "t2".into(),
        });
        assert!(!m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t0".into(),
            outcome: TurnOutcomeClass::Failed {
                message: "stale failure".into(),
            },
        }));
        assert!(m.turn_in_flight());
        assert_eq!(m.error_domains().turn, None);
    }

    #[test]
    fn cancellation_clears_turn_error_without_marking_unread_completion() {
        let mut m = SessionActivityMachine::new();
        m.apply(ActivityTransition::TurnStarted {
            turn_id: "t1".into(),
        });
        m.apply(ActivityTransition::SetDomainError {
            domain: SessionErrorDomain::Turn,
            message: Some("transient model error".into()),
        });
        assert!(m.turn_in_flight());
        assert_eq!(
            m.discreet_error().as_deref(),
            Some("transient model error")
        );

        m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Cancelled,
        });
        let s = m.summary(0, 0, None);
        assert!(!s.turn_in_flight);
        assert!(!s.unread_completion);
        assert!(!s.unread_error);
        assert_eq!(s.discreet_error, None);
        assert_eq!(s.error_domains.turn, None);
    }

    #[test]
    fn missing_outcome_keeps_turn_pending_without_inferring_success() {
        let mut m = SessionActivityMachine::new();
        m.apply(ActivityTransition::TurnStarted {
            turn_id: "t1".into(),
        });
        m.apply(ActivityTransition::TurnDisappearedWithoutOutcome);

        assert!(m.is_outcome_pending());
        assert_eq!(m.pending_outcome_turn_id(), Some("t1"));
        assert!(m.turn_in_flight());
        assert!(!m.unread_completion());
        assert!(!m.unread_error());

        // When the actual outcome later arrives, it resolves cleanly.
        m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Completed,
        });
        assert!(!m.is_outcome_pending());
        assert!(!m.turn_in_flight());
        assert!(m.unread_completion());
    }

    #[test]
    fn clearing_jobs_or_history_error_never_clobbers_turn_error() {
        let mut m = SessionActivityMachine::new();
        m.apply(ActivityTransition::TurnStarted {
            turn_id: "t1".into(),
        });
        m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Failed {
                message: "jobs refresh failed: lookalike turn error".into(),
            },
        });
        m.apply(ActivityTransition::SetDomainError {
            domain: SessionErrorDomain::Jobs,
            message: Some("jobs refresh failed: 500".into()),
        });
        m.apply(ActivityTransition::SetDomainError {
            domain: SessionErrorDomain::History,
            message: Some("history delta fetch failed: 503".into()),
        });

        // Clearing Jobs and History must NOT touch the Turn error even with matching prefix.
        m.apply(ActivityTransition::SetDomainError {
            domain: SessionErrorDomain::Jobs,
            message: None,
        });
        m.apply(ActivityTransition::SetDomainError {
            domain: SessionErrorDomain::History,
            message: None,
        });
        assert_eq!(
            m.error_domains().turn.as_deref(),
            Some("jobs refresh failed: lookalike turn error")
        );
        assert_eq!(m.error_domains().jobs, None);
        assert_eq!(m.error_domains().history, None);
        assert_eq!(
            m.discreet_error().as_deref(),
            Some("jobs refresh failed: lookalike turn error")
        );
    }

    #[test]
    fn delayed_turn_error_for_finalized_or_superseded_turn_is_ignored() {
        let mut m = SessionActivityMachine::new();
        m.apply(ActivityTransition::TurnStarted {
            turn_id: "t1".into(),
        });
        m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Completed,
        });
        assert_eq!(m.error_domains().turn, None);

        // Delayed error for already-finalized t1 while idle must be ignored.
        assert!(!m.apply(ActivityTransition::TurnError {
            turn_id: Some("t1".into()),
            message: "late model error".into(),
        }));
        assert_eq!(m.error_domains().turn, None);
        assert!(!m.unread_error());

        // Start t2, then supersede with t3; delayed error for t2 must not contaminate t3.
        m.apply(ActivityTransition::TurnStarted {
            turn_id: "t2".into(),
        });
        m.apply(ActivityTransition::TurnStarted {
            turn_id: "t3".into(),
        });
        assert!(!m.apply(ActivityTransition::TurnError {
            turn_id: Some("t2".into()),
            message: "superseded t2 error".into(),
        }));
        assert_eq!(m.error_domains().turn, None);

        // Error targeting active t3 applies while keeping t3 in-flight.
        assert!(m.apply(ActivityTransition::TurnError {
            turn_id: Some("t3".into()),
            message: "active t3 error".into(),
        }));
        assert!(m.turn_in_flight());
        assert_eq!(m.error_domains().turn.as_deref(), Some("active t3 error"));
    }

    #[test]
    fn reconcile_baseline_marks_unread_for_turns_finishing_during_disconnect() {
        let mut m = SessionActivityMachine::new();
        m.apply(ActivityTransition::SeedBaseline {
            finalized_turn_ids: vec!["t0".into()],
            active_turn_id: Some("t1".into()),
            anonymous_turn_in_flight: false,
            systemic_error: None,
        });
        assert!(m.turn_in_flight());

        // Disconnect & resync after t1 completed while disconnected.
        m.apply(ActivityTransition::ReconcileBaseline {
            finalized_turn_ids: vec!["t0".into(), "t1".into()],
            confirmed_outcomes: vec![
                ("t0".into(), TurnOutcomeClass::Completed),
                ("t1".into(), TurnOutcomeClass::Completed),
            ],
            active_turn_id: None,
            anonymous_turn_in_flight: false,
            systemic_error: None,
        });
        assert!(!m.turn_in_flight());
        assert!(m.unread_completion());
        assert!(!m.unread_error());

        // Operator clears unread; subsequent ordinary resync must NOT re-mark unread.
        m.apply(ActivityTransition::SetUnread { unread: false });
        m.apply(ActivityTransition::ReconcileBaseline {
            finalized_turn_ids: vec!["t0".into(), "t1".into()],
            confirmed_outcomes: vec![
                ("t0".into(), TurnOutcomeClass::Completed),
                ("t1".into(), TurnOutcomeClass::Completed),
            ],
            active_turn_id: None,
            anonymous_turn_in_flight: false,
            systemic_error: None,
        });
        assert!(!m.unread_completion());

        // Now start t2, disconnect, and resync after t2 failed while disconnected.
        m.apply(ActivityTransition::TurnStarted {
            turn_id: "t2".into(),
        });
        m.apply(ActivityTransition::ReconcileBaseline {
            finalized_turn_ids: vec!["t0".into(), "t1".into(), "t2".into()],
            confirmed_outcomes: vec![
                ("t0".into(), TurnOutcomeClass::Completed),
                ("t1".into(), TurnOutcomeClass::Completed),
                (
                    "t2".into(),
                    TurnOutcomeClass::Failed {
                        message: "Turn failed".into(),
                    },
                ),
            ],
            active_turn_id: None,
            anonymous_turn_in_flight: false,
            systemic_error: None,
        });
        assert!(!m.turn_in_flight());
        assert!(!m.unread_completion());
        assert!(m.unread_error());
        assert_eq!(m.error_domains().turn.as_deref(), Some("Turn failed"));

        // Another ordinary resync preserves the turn error and unread_error state.
        m.apply(ActivityTransition::ReconcileBaseline {
            finalized_turn_ids: vec!["t0".into(), "t1".into(), "t2".into()],
            confirmed_outcomes: vec![
                ("t0".into(), TurnOutcomeClass::Completed),
                ("t1".into(), TurnOutcomeClass::Completed),
                (
                    "t2".into(),
                    TurnOutcomeClass::Failed {
                        message: "Turn failed".into(),
                    },
                ),
            ],
            active_turn_id: None,
            anonymous_turn_in_flight: false,
            systemic_error: None,
        });
        assert_eq!(m.error_domains().turn.as_deref(), Some("Turn failed"));
        assert!(m.unread_error());
    }

    #[test]
    fn reconcile_baseline_does_not_resurrect_turn_with_confirmed_outcome_still_active_in_sync() {
        let mut m = SessionActivityMachine::new();
        m.apply(ActivityTransition::SeedBaseline {
            finalized_turn_ids: vec!["t0".into()],
            active_turn_id: Some("t1".into()),
            anonymous_turn_in_flight: false,
            systemic_error: None,
        });
        assert!(m.turn_in_flight());

        // /sync still reports t1 active while /history already has its confirmed completion.
        m.apply(ActivityTransition::ReconcileBaseline {
            finalized_turn_ids: vec!["t0".into(), "t1".into()],
            confirmed_outcomes: vec![
                ("t0".into(), TurnOutcomeClass::Completed),
                ("t1".into(), TurnOutcomeClass::Completed),
            ],
            active_turn_id: Some("t1".into()),
            anonymous_turn_in_flight: false,
            systemic_error: None,
        });
        assert!(!m.turn_in_flight());
        assert_eq!(m.active_turn_id(), None);
        assert!(!m.is_outcome_pending());
        assert!(m.unread_completion());
        assert!(m.is_turn_finalized("t1"));

        // Stale /sync still reporting already-finalized t1 active on a later resync is ignored.
        m.apply(ActivityTransition::ReconcileBaseline {
            finalized_turn_ids: vec!["t0".into(), "t1".into()],
            confirmed_outcomes: vec![],
            active_turn_id: Some("t1".into()),
            anonymous_turn_in_flight: false,
            systemic_error: None,
        });
        assert!(!m.turn_in_flight());
        assert!(m.is_turn_finalized("t1"));

        // Same race when t2 fails between /sync and /history.
        m.apply(ActivityTransition::TurnStarted {
            turn_id: "t2".into(),
        });
        m.apply(ActivityTransition::ReconcileBaseline {
            finalized_turn_ids: vec!["t0".into(), "t1".into(), "t2".into()],
            confirmed_outcomes: vec![(
                "t2".into(),
                TurnOutcomeClass::Failed {
                    message: "tool boom".into(),
                },
            )],
            active_turn_id: Some("t2".into()),
            anonymous_turn_in_flight: false,
            systemic_error: None,
        });
        assert!(!m.turn_in_flight());
        assert_eq!(m.active_turn_id(), None);
        assert!(m.unread_error());
        assert_eq!(m.error_domains().turn.as_deref(), Some("tool boom"));
        assert!(m.is_turn_finalized("t2"));
    }

    #[test]
    fn reconcile_baseline_preserves_pending_named_and_anonymous_turns_absent_from_baseline() {
        // Case A: named pending turn absent from truncated baseline history stays pending.
        let mut m = SessionActivityMachine::new();
        m.apply(ActivityTransition::TurnStarted {
            turn_id: "t1".into(),
        });
        m.apply(ActivityTransition::TurnDisappearedWithoutOutcome);
        assert_eq!(m.pending_outcome_turn_id(), Some("t1"));

        m.apply(ActivityTransition::ReconcileBaseline {
            finalized_turn_ids: vec!["t0".into()],
            confirmed_outcomes: vec![],
            active_turn_id: None,
            anonymous_turn_in_flight: false,
            systemic_error: None,
        });
        assert!(m.is_outcome_pending());
        assert_eq!(m.pending_outcome_turn_id(), Some("t1"));
        assert!(m.turn_in_flight());
        assert!(!m.unread_completion());

        // A demonstrably newer turn outcome supersedes pending t1 cleanly.
        m.apply(ActivityTransition::ReconcileBaseline {
            finalized_turn_ids: vec!["t0".into(), "t2".into()],
            confirmed_outcomes: vec![("t2".into(), TurnOutcomeClass::Completed)],
            active_turn_id: None,
            anonymous_turn_in_flight: false,
            systemic_error: None,
        });
        assert!(!m.is_outcome_pending());
        assert_eq!(m.pending_outcome_turn_id(), None);
        assert!(!m.turn_in_flight());
        assert!(m.unread_completion());

        // Case B: active turn absent from baseline transitions to pending (not dropped).
        let mut m2 = SessionActivityMachine::new();
        m2.apply(ActivityTransition::TurnStarted {
            turn_id: "t3".into(),
        });
        m2.apply(ActivityTransition::ReconcileBaseline {
            finalized_turn_ids: vec![],
            confirmed_outcomes: vec![],
            active_turn_id: None,
            anonymous_turn_in_flight: false,
            systemic_error: None,
        });
        assert!(m2.is_outcome_pending());
        assert_eq!(m2.pending_outcome_turn_id(), Some("t3"));
        assert!(m2.turn_in_flight());

        // Case C: anonymous in-flight / pending state survives resync until confirmed outcome.
        let mut m3 = SessionActivityMachine::new();
        m3.apply(ActivityTransition::AnonymousTurnStarted);
        m3.apply(ActivityTransition::ReconcileBaseline {
            finalized_turn_ids: vec!["t_unconfirmed".into()],
            confirmed_outcomes: vec![],
            active_turn_id: None,
            anonymous_turn_in_flight: false,
            systemic_error: None,
        });
        assert!(m3.is_outcome_pending());
        assert!(m3.turn_in_flight());
        assert!(!m3.is_turn_finalized("t_unconfirmed"));

        // Second resync without outcome still preserves anonymous pending state.
        m3.apply(ActivityTransition::ReconcileBaseline {
            finalized_turn_ids: vec!["t_unconfirmed".into()],
            confirmed_outcomes: vec![],
            active_turn_id: None,
            anonymous_turn_in_flight: false,
            systemic_error: None,
        });
        assert!(m3.is_outcome_pending());
        assert!(m3.turn_in_flight());

        // Confirmed outcome settles anonymous pending state cleanly.
        m3.apply(ActivityTransition::TurnOutcome {
            turn_id: "t_unconfirmed".into(),
            outcome: TurnOutcomeClass::Completed,
        });
        assert!(!m3.is_outcome_pending());
        assert!(!m3.turn_in_flight());
        assert!(m3.unread_completion());
    }

    #[test]
    fn inferred_completion_can_be_corrected_once_by_authoritative_outcome() {
        // Case A: Authoritative Failed after inferred Completed clears unread_completion
        // and surfaces the error; a subsequent duplicate outcome is rejected.
        let mut m = SessionActivityMachine::new();
        m.apply(ActivityTransition::TurnStarted { turn_id: "t1".into() });
        m.apply(ActivityTransition::TurnDisappearedWithoutOutcome);
        assert_eq!(m.finalize_idle_turn(), Some(TurnOutcomeClass::Completed));
        assert!(m.unread_completion());
        assert!(!m.unread_error());

        assert!(m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Failed {
                message: "harness crash".into(),
            },
        }));
        assert!(!m.unread_completion());
        assert!(m.unread_error());
        assert_eq!(m.error_domains().turn.as_deref(), Some("harness crash"));
        assert!(!m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Completed,
        }));
        assert!(!m.unread_completion());
        assert_eq!(m.error_domains().turn.as_deref(), Some("harness crash"));

        // Case B: Authoritative Cancelled after inferred Completed clears unread_completion.
        let mut m2 = SessionActivityMachine::new();
        m2.apply(ActivityTransition::TurnStarted { turn_id: "t1".into() });
        m2.apply(ActivityTransition::TurnDisappearedWithoutOutcome);
        assert_eq!(m2.finalize_idle_turn(), Some(TurnOutcomeClass::Completed));
        assert!(m2.unread_completion());

        assert!(m2.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Cancelled,
        }));
        assert!(!m2.unread_completion());
        assert!(!m2.unread_error());
        assert!(!m2.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Failed {
                message: "late duplicate".into(),
            },
        }));
        assert!(!m2.unread_error());

        // Case C: Authoritative Completed after inferred Completed promotes without
        // double-notifying, and blocks any later correction.
        let mut m3 = SessionActivityMachine::new();
        m3.apply(ActivityTransition::TurnStarted { turn_id: "t1".into() });
        m3.apply(ActivityTransition::TurnDisappearedWithoutOutcome);
        assert_eq!(m3.finalize_idle_turn(), Some(TurnOutcomeClass::Completed));
        m3.apply(ActivityTransition::SetUnread { unread: false });
        assert!(!m3.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Completed,
        }));
        assert!(!m3.unread_completion());
        assert!(!m3.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Failed {
                message: "too late".into(),
            },
        }));
        assert!(!m3.unread_error());

        // Case D: Superseded inferred turn cannot overwrite a newer turn's state.
        let mut m4 = SessionActivityMachine::new();
        m4.apply(ActivityTransition::TurnStarted { turn_id: "t1".into() });
        m4.apply(ActivityTransition::TurnDisappearedWithoutOutcome);
        assert_eq!(m4.finalize_idle_turn(), Some(TurnOutcomeClass::Completed));
        m4.apply(ActivityTransition::TurnStarted { turn_id: "t2".into() });
        assert!(!m4.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Failed {
                message: "stale failure".into(),
            },
        }));
        assert_eq!(m4.active_turn_id(), Some("t2"));
        assert!(m4.error_domains().turn.is_none());
    }

    #[test]
    fn inferred_idle_after_authoritative_outcome_preserves_authoritative_state() {
        for (outcome, expect_error) in [
            (
                TurnOutcomeClass::Failed {
                    message: "harness crash".into(),
                },
                true,
            ),
            (TurnOutcomeClass::Cancelled, false),
        ] {
            let mut m = SessionActivityMachine::new();
            m.apply(ActivityTransition::TurnStarted { turn_id: "t1".into() });
            assert!(m.apply(ActivityTransition::TurnOutcome {
                turn_id: "t1".into(),
                outcome,
            }));
            m.apply(ActivityTransition::ReconcileBaseline {
                finalized_turn_ids: vec!["t1".into()],
                confirmed_outcomes: vec![],
                active_turn_id: None,
                anonymous_turn_in_flight: false,
                systemic_error: None,
            });
            assert_eq!(m.finalize_idle_turn(), None);
            assert!(!m.turn_in_flight());
            assert!(!m.unread_completion());
            assert_eq!(m.unread_error(), expect_error);
            if expect_error {
                assert_eq!(m.error_domains().turn.as_deref(), Some("harness crash"));
            } else {
                assert!(m.error_domains().turn.is_none());
            }
        }
    }

    #[test]
    fn outcome_revision_tracks_new_outcomes_and_inferred_corrections() {
        let mut m = SessionActivityMachine::new();
        assert_eq!(m.outcome_revision(), 0);

        // Inferred failure bumps outcome_revision and records non-success outcome.
        m.apply(ActivityTransition::TurnStarted { turn_id: "t1".into() });
        m.apply(ActivityTransition::TurnError {
            turn_id: Some("t1".into()),
            message: "transient error".into(),
        });
        assert_eq!(
            m.finalize_idle_turn(),
            Some(TurnOutcomeClass::Failed {
                message: "transient error".into(),
            })
        );
        assert_eq!(m.outcome_revision(), 1);
        assert_eq!(
            m.non_success_turn_outcome("t1"),
            Some(&TurnOutcomeClass::Failed {
                message: "transient error".into(),
            })
        );

        // Authoritative correction to Completed bumps outcome_revision and clears non-success outcome.
        assert!(m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Completed,
        }));
        assert_eq!(m.outcome_revision(), 2);
        assert!(m.unread_completion());
        assert!(!m.unread_error());
        assert_eq!(m.non_success_turn_outcome("t1"), None);

        // Duplicate outcome does NOT bump outcome_revision.
        assert!(!m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Completed,
        }));
        assert_eq!(m.outcome_revision(), 2);

        // Matching authoritative confirmation for inferred cancellation does NOT bump outcome_revision.
        m.apply(ActivityTransition::TurnStarted { turn_id: "t2".into() });
        m.record_cancellation(Some("t2"));
        assert_eq!(m.finalize_idle_turn(), Some(TurnOutcomeClass::Cancelled));
        assert_eq!(m.outcome_revision(), 3);
        assert_eq!(
            m.non_success_turn_outcome("t2"),
            Some(&TurnOutcomeClass::Cancelled)
        );
        assert!(!m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t2".into(),
            outcome: TurnOutcomeClass::Cancelled,
        }));
        assert_eq!(m.outcome_revision(), 3);
        assert_eq!(
            m.non_success_turn_outcome("t2"),
            Some(&TurnOutcomeClass::Cancelled)
        );
    }

    #[test]
    fn duplicate_completed_outcome_does_not_clear_finalized_non_success_outcome() {
        let mut m = SessionActivityMachine::new();

        m.apply(ActivityTransition::TurnStarted { turn_id: "t1".into() });
        assert!(m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Cancelled,
        }));
        assert_eq!(
            m.non_success_turn_outcome("t1"),
            Some(&TurnOutcomeClass::Cancelled)
        );
        assert!(!m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: TurnOutcomeClass::Completed,
        }));
        assert_eq!(
            m.non_success_turn_outcome("t1"),
            Some(&TurnOutcomeClass::Cancelled)
        );
        assert!(!m.unread_completion());

        m.apply(ActivityTransition::TurnStarted { turn_id: "t2".into() });
        assert!(m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t2".into(),
            outcome: TurnOutcomeClass::Failed {
                message: "boom".into(),
            },
        }));
        assert!(!m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t2".into(),
            outcome: TurnOutcomeClass::Completed,
        }));
        assert_eq!(
            m.non_success_turn_outcome("t2"),
            Some(&TurnOutcomeClass::Failed {
                message: "boom".into(),
            })
        );
        assert!(m.unread_error());
        assert!(!m.unread_completion());
    }

    #[test]
    fn generic_turn_outcome_preserves_same_turn_error_and_does_not_leak_to_next_turn() {
        let mut m = SessionActivityMachine::new();

        m.apply(ActivityTransition::TurnStarted { turn_id: "t1".into() });
        m.apply(ActivityTransition::TurnError {
            turn_id: Some("t1".into()),
            message: "IterationCapReached: pre_model_turn hook 'guard' blocked".into(),
        });
        assert!(m.turn_in_flight());
        assert_eq!(
            m.error_domains().turn.as_deref(),
            Some("IterationCapReached: pre_model_turn hook 'guard' blocked")
        );

        // Generic errored outcome for the same turn preserves the specific TurnError.
        m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t1".into(),
            outcome: classify_turn_outcome("errored", None),
        });
        assert!(!m.turn_in_flight());
        assert_eq!(
            m.error_domains().turn.as_deref(),
            Some("IterationCapReached: pre_model_turn hook 'guard' blocked")
        );
        assert_eq!(
            m.non_success_turn_outcome("t1"),
            Some(&TurnOutcomeClass::Failed {
                message: "IterationCapReached: pre_model_turn hook 'guard' blocked".into(),
            })
        );

        // A later turn failing without a prior TurnError must NOT inherit t1's error,
        // even if TurnOutcome arrives directly without TurnStarted.
        m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t2".into(),
            outcome: classify_turn_outcome("errored", None),
        });
        assert_eq!(m.error_domains().turn.as_deref(), Some("Turn errored"));

        // Starting a fresh turn clears the previous turn error and falls back cleanly on failure.
        m.apply(ActivityTransition::TurnStarted { turn_id: "t3".into() });
        assert_eq!(m.error_domains().turn, None);
        m.apply(ActivityTransition::TurnOutcome {
            turn_id: "t3".into(),
            outcome: classify_turn_outcome("errored", None),
        });
        assert_eq!(m.error_domains().turn.as_deref(), Some("Turn errored"));
    }
}

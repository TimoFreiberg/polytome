use super::*;
use pt_bridge::{CompactionPhase as Phase, CompactionStatus};
use pt_wire::CompactionObservationV1 as Observation;

fn usage_pct(usage: Option<&pt_wire::ContextUsageSnapshot>) -> Option<u32> {
    let u = usage?;
    let limit = u
        .effective_limit_tokens
        .filter(|v| *v > 0)
        .unwrap_or(u.limit_tokens);
    let overhead = if u.usage_includes_fixed_overhead {
        0
    } else {
        u.fixed_overhead_tokens.unwrap_or_default()
    };
    (limit > 0).then(|| {
        ((u.used_tokens.saturating_add(overhead) as f64 * 100.0 / limit as f64).round() as u32)
            .min(100)
    })
}

fn readable(reason: &str) -> String {
    match reason {
        "satisfied_by_automatic" => "Automatic compaction already ran.".into(),
        "summary_too_short" => "Summary was too short".into(),
        "no_model_fits" => "No model fits the context".into(),
        "hook_blocked" => "A hook blocked compaction.".into(),
        "shutdown" => "The session shut down.".into(),
        "admission_failed" => "The session could not start compaction.".into(),
        "durable_state_inconsistent" => "Saved session state was inconsistent.".into(),
        "user_cancelled" | "user_requested" => "Cancelled by user".into(),
        _ => reason.replace('_', " "),
    }
}

fn failure(value: &serde_json::Value) -> String {
    if let Some(detail) = value
        .get("detail")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
    {
        return detail.to_owned();
    }
    readable(
        value
            .as_str()
            .or_else(|| value.get("type")?.as_str())
            .unwrap_or("Unknown failure"),
    )
}

fn live(phase: &Phase) -> bool {
    matches!(
        phase,
        Phase::Queued | Phase::Running { .. } | Phase::Retrying { .. }
    )
}

fn marker_id(id: &str) -> String {
    format!("compaction-{id}")
}

impl SessionReducer {
    pub(super) fn compaction_event(&mut self, event: &DaemonEvent, ms: i64) -> Vec<BridgeEvent> {
        let (id, phase) = match event {
            DaemonEvent::CompactionQueued(e) => (e.compaction_id.as_ref(), Phase::Queued),
            DaemonEvent::CompactionDiscarded(e) => (
                e.compaction_id.as_ref(),
                Phase::Discarded {
                    reason: readable(&e.reason),
                },
            ),
            DaemonEvent::CompactionStarted(e) if e.subagent_handle.is_none() => (
                Some(&e.compaction_id),
                Phase::Running {
                    reason: Some(e.reason.clone()),
                },
            ),
            DaemonEvent::CompactionRetry(e) if e.subagent_handle.is_none() => (
                Some(&e.compaction_id),
                Phase::Retrying {
                    attempt: e.attempt,
                    max_attempts: e.max_attempts,
                    reason: failure(&e.reason),
                },
            ),
            DaemonEvent::CompactionComplete(e) if e.subagent_handle.is_none() => {
                self.state_refresh_requested = true;
                self.pending_resync
                    .get_or_insert(("compaction".into(), SnapshotReplaceReason::Compaction));
                (
                    Some(&e.compaction_id),
                    Phase::Completed {
                        preserved_files_count: Some(e.preserved_files_count),
                        todos_count: Some(e.todos_count),
                        after_pct: None,
                    },
                )
            }
            DaemonEvent::CompactionCancelled(e) if e.subagent_handle.is_none() => (
                Some(&e.compaction_id),
                Phase::Cancelled {
                    reason: readable(&e.reason),
                },
            ),
            DaemonEvent::CompactionFailed(e) if e.subagent_handle.is_none() => (
                Some(&e.compaction_id),
                Phase::Failed {
                    reason: failure(&e.reason),
                    auto_retry: e.threshold_retry.is_some(),
                },
            ),
            _ => return vec![],
        };
        self.set_compaction(id.cloned(), phase, ms, None, true)
    }

    // A public fencepost may omit its ID. Only bind newly appended history to
    // an outstanding operation, and remember that exact item on later replays.
    fn awaiting_summary(&self) -> Option<String> {
        self.slots.iter().rev().find_map(|slot| {
            let TranscriptSlot::Marker(key) = slot else {
                return None;
            };
            let marker = self.markers.get(key)?;
            let status = marker.compaction.as_ref()?;
            if marker.detail.is_none()
                && matches!(
                    status.phase,
                    Phase::Running { .. } | Phase::Retrying { .. } | Phase::Completed { .. }
                )
            {
                return status.compaction_id.clone();
            }
            None
        })
    }

    pub(super) fn match_compaction_history(
        &mut self,
        items: &[PublicHistoryItemV1],
        reason: SnapshotReplaceReason,
    ) {
        let mut prior = std::mem::take(&mut self.anonymous_compaction_ids);
        let mut pending = if reason == SnapshotReplaceReason::Compaction {
            self.awaiting_summary()
        } else {
            None
        };
        for item in items.iter().rev() {
            let PublicHistoryBodyV1::Compaction(body) = &item.body else {
                continue;
            };
            if body.compaction_id.is_some() {
                if body.compaction_id == pending {
                    pending = None;
                }
                continue;
            }
            let fingerprint = history_item_fingerprint(item);
            let id = prior.remove(&fingerprint).or_else(|| {
                if self.history_seen.contains(&item.raw_index) {
                    None
                } else {
                    pending.take()
                }
            });
            if let Some(id) = id {
                self.anonymous_compaction_ids.insert(fingerprint, id);
            }
        }
    }

    pub(super) fn compaction_history(
        &mut self,
        item: &PublicHistoryItemV1,
        body: &pt_wire::PublicCompactionBodyV1,
        emit: bool,
    ) -> Vec<BridgeEvent> {
        let id = body.compaction_id.clone().or_else(|| {
            let fingerprint = history_item_fingerprint(item);
            if emit {
                let id = self.awaiting_summary()?;
                self.anonymous_compaction_ids
                    .insert(fingerprint, id.clone());
                Some(id)
            } else {
                self.anonymous_compaction_ids.get(&fingerprint).cloned()
            }
        });
        self.set_compaction(
            id,
            Phase::Completed {
                preserved_files_count: None,
                todos_count: None,
                after_pct: None,
            },
            0,
            Some((item, &body.summary.text)),
            emit,
        )
    }

    fn set_compaction(
        &mut self,
        id: Option<String>,
        phase: Phase,
        ms: i64,
        history: Option<(&PublicHistoryItemV1, &str)>,
        emit: bool,
    ) -> Vec<BridgeEvent> {
        let key = id
            .as_deref()
            .map(marker_id)
            .unwrap_or_else(|| match history {
                Some((item, _)) => format!("marker-{}", item.raw_index),
                None => format!("queued-{ms}-{}", self.slots.len()),
            });
        // Some queued requests have no ID until promotion.
        let old_key = if self.markers.contains_key(&key) || history.is_some() {
            key.clone()
        } else {
            self.markers
                .values()
                .find(|m| {
                    m.compaction.as_ref().is_some_and(|c| {
                        matches!(c.phase, Phase::Queued)
                            && (id.is_none() || c.compaction_id.is_none())
                    })
                })
                .map(|m| m.id.clone())
                .unwrap_or_else(|| key.clone())
        };
        let mut marker =
            self.markers
                .get(&old_key)
                .cloned()
                .unwrap_or_else(|| LifecycleMarkerItem {
                    id: key.clone(),
                    marker_type: LifecycleMarkerType::Compaction,
                    notice_kind: None,
                    rewind_target_id: None,
                    label: String::new(),
                    detail: None,
                    compaction: None,
                });
        let status = marker.compaction.get_or_insert_with(|| CompactionStatus {
            compaction_id: id.clone(),
            started_at_ms: None,
            elapsed_ms: None,
            before_pct: None,
            phase: Phase::Queued,
        });
        if !live(&status.phase) && live(&phase) {
            return vec![];
        }
        if let Some((item, summary)) = history {
            marker.rewind_target_id = item.prompt_id.clone();
            marker.detail = Some(serde_json::json!({"summary":summary,"compaction_id":id}));
            if !matches!(status.phase, Phase::Completed { .. }) {
                status.phase = phase;
            }
        } else {
            if matches!(phase, Phase::Running { .. } | Phase::Retrying { .. })
                && status.started_at_ms.is_none()
            {
                status.started_at_ms = Some(ms);
                status.before_pct = usage_pct(
                    self.sync
                        .as_ref()
                        .and_then(|s| s.context.usage.as_ref())
                        .or_else(|| self.state.as_ref()?.context_usage.as_ref()),
                );
            }
            if !live(&phase) {
                status.elapsed_ms = status
                    .started_at_ms
                    .map(|start| ms.saturating_sub(start).max(0));
            }
            status.phase = phase;
        }
        status.compaction_id = id.or_else(|| status.compaction_id.clone());
        marker.label = match status.phase {
            Phase::Queued => "Compaction queued",
            Phase::Running { .. } | Phase::Retrying { .. } => "Compacting context",
            Phase::Completed { .. } => "Context compacted",
            Phase::Cancelled { .. } => "Compaction cancelled",
            Phase::Failed { .. } => "Compaction failed",
            Phase::Discarded { .. } => "Compaction discarded",
        }
        .into();
        marker.id = key.clone();
        if !self.markers.contains_key(&old_key) {
            return self.add_marker(key, marker, emit);
        }
        if key != old_key {
            self.markers.remove(&old_key);
            for slot in &mut self.slots {
                if let TranscriptSlot::Marker(k) = slot {
                    if *k == old_key {
                        *k = key.clone();
                    }
                }
            }
        }
        self.markers.insert(key, marker.clone());
        if !emit {
            return vec![];
        }
        vec![BridgeEvent::SessionCompactionUpdated {
            session_key: self.metadata.session_key.clone(),
            marker_id: old_key,
            marker: Some(marker),
        }]
    }

    pub(super) fn observe_compactions(
        &mut self,
        state: &SessionStateSnapshot,
        emit: bool,
    ) -> Vec<BridgeEvent> {
        let (active, queued) = match &state.compaction_observation {
            Some(Observation::Active(a)) => (Some(&a.compaction_id), a.queued_manual.as_ref()),
            Some(Observation::Idle(i)) => (None, i.queued_manual.as_ref()),
            _ => return vec![],
        };
        let mut events = vec![];
        for (id, phase) in [
            (active, Phase::Running { reason: None }),
            (queued, Phase::Queued),
        ] {
            if let Some(id) = id {
                let existing = self
                    .markers
                    .get(&marker_id(id))
                    .and_then(|m| m.compaction.as_ref());
                if existing.is_none()
                    || (Some(id) == active
                        && existing.is_some_and(|c| matches!(c.phase, Phase::Queued)))
                {
                    events.extend(self.set_compaction(
                        Some(id.clone()),
                        phase,
                        now_ms(),
                        None,
                        emit,
                    ));
                }
            }
        }
        let stale: Vec<_> = self
            .markers
            .iter()
            .filter_map(|(key, m)| {
                let c = m.compaction.as_ref()?;
                (live(&c.phase)
                    && !c
                        .compaction_id
                        .as_ref()
                        .is_some_and(|id| Some(id) == active || Some(id) == queued))
                .then(|| key.clone())
            })
            .collect();
        for key in stale {
            self.markers.remove(&key);
            self.slots
                .retain(|slot| !matches!(slot,TranscriptSlot::Marker(k) if k==&key));
            events.push(BridgeEvent::SessionCompactionUpdated {
                session_key: self.metadata.session_key.clone(),
                marker_id: key,
                marker: None,
            });
        }
        events
    }

    pub(super) fn restore_compactions(
        &mut self,
        previous: HashMap<String, LifecycleMarkerItem>,
        state: &SessionStateSnapshot,
        reason: SnapshotReplaceReason,
    ) {
        for (key, mut old) in previous {
            let Some(status) = old.compaction.as_mut() else {
                continue;
            };
            if let Phase::Completed { after_pct, .. } = &mut status.phase {
                if reason == SnapshotReplaceReason::Compaction
                    && after_pct.is_none()
                    && status.before_pct.is_some()
                {
                    *after_pct = usage_pct(
                        state
                            .context_usage
                            .as_ref()
                            .or_else(|| self.sync.as_ref()?.context.usage.as_ref()),
                    );
                }
                if let Some(marker) = self.markers.get_mut(&key) {
                    marker.compaction = old.compaction;
                } else if reason == SnapshotReplaceReason::Compaction && old.detail.is_none() {
                    self.add_marker(key, old, false);
                }
            } else if live(&status.phase)
                && state.compaction_observation.is_some()
                && !self.markers.contains_key(&key)
            {
                self.add_marker(key, old, false);
            }
        }
        self.observe_compactions(state, false);
    }
}

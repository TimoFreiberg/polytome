//! Per-session tool-touch evidence merging, rewind truncation, and helpers.

use std::collections::HashMap;

use pt_bridge::EvidenceEntry;

/// Truncate an evidence log so only entries belonging to `surviving_turns` remain.
///
/// `surviving_turns` is the ordered list of `(turn_index, prompt_id)` currently present in the
/// session transcript. Any entry with `turn_index >= surviving_turns.len()` is removed, and any
/// entry (main-agent or subagent) whose `prompt_id` conflicts with the surviving turn at the same
/// `turn_index` (e.g., after rewind + re-prompt) is also removed.
pub fn truncate_evidence_for_turns(
    entries: Vec<EvidenceEntry>,
    surviving_turns: &[(u64, Option<String>)],
) -> Vec<EvidenceEntry> {
    let surviving_count = surviving_turns.len() as u64;
    let prompt_by_turn: HashMap<u64, Option<&str>> = surviving_turns
        .iter()
        .map(|(idx, pid)| (*idx, pid.as_deref()))
        .collect();

    entries
        .into_iter()
        .filter(|entry| {
            if entry.turn_index >= surviving_count {
                return false;
            }
            if let (Some(entry_pid), Some(Some(surviving_pid))) = (
                entry.prompt_id.as_deref(),
                prompt_by_turn.get(&entry.turn_index),
            ) {
                if entry_pid != *surviving_pid {
                    return false;
                }
            }
            true
        })
        .collect()
}

fn entries_match(a: &EvidenceEntry, b: &EvidenceEntry) -> bool {
    if let (Some(call_a), Some(call_b)) = (&a.call_id, &b.call_id) {
        return call_a == call_b && a.subagent_id == b.subagent_id;
    }
    a.prompt_id == b.prompt_id
        && a.turn_index == b.turn_index
        && a.kind == b.kind
        && a.abs_path == b.abs_path
        && a.subagent_id == b.subagent_id
}

/// Merge persisted session evidence with freshly hydrated baseline evidence on session reopen,
/// resync, or rewind.
///
/// - Drops any persisted entries past `surviving_turns` or with a conflicting `prompt_id`
///   (rewind truncation and rewind + re-prompt).
/// - Never duplicates entries present in both `persisted` and `fresh` (keyed by
///   `(subagent_id, call_id)` when `call_id` is present).
/// - Preserves locally observed `diff_preview`s when reopened checkpointed history omits
///   `live_display`, without ever inventing diffs.
/// - Retains surviving subagent entries (`subagent_id.is_some()`), since main-session
///   `PublicHistoryPageV1` does not replay subagent tool results.
pub fn merge_reopened_evidence(
    persisted: Vec<EvidenceEntry>,
    fresh: Vec<EvidenceEntry>,
    surviving_turns: &[(u64, Option<String>)],
    is_rewind: bool,
) -> Vec<EvidenceEntry> {
    let persisted = truncate_evidence_for_turns(persisted, surviving_turns);
    let fresh = if is_rewind {
        truncate_evidence_for_turns(fresh, surviving_turns)
    } else {
        fresh
    };

    let mut consumed = vec![false; persisted.len()];
    let mut merged: Vec<EvidenceEntry> = Vec::with_capacity(fresh.len() + persisted.len());

    for mut entry in fresh {
        if let Some((idx, prev)) = persisted
            .iter()
            .enumerate()
            .find(|(idx, prev)| !consumed[*idx] && entries_match(prev, &entry))
        {
            consumed[idx] = true;
            if entry.diff_preview.is_none() && prev.diff_preview.is_some() {
                entry.diff_preview = prev.diff_preview.clone();
            }
            if entry.call_id.is_none() && prev.call_id.is_some() {
                entry.call_id = prev.call_id.clone();
            }
        }
        merged.push(entry);
    }

    // Retain surviving subagent entries in turn order without duplicating.
    for (idx, prev) in persisted.into_iter().enumerate() {
        if consumed[idx] || prev.subagent_id.is_none() {
            continue;
        }
        if merged.iter().any(|existing| entries_match(existing, &prev)) {
            continue;
        }
        let insert_at = merged
            .iter()
            .position(|existing| existing.turn_index > prev.turn_index)
            .unwrap_or(merged.len());
        merged.insert(insert_at, prev);
    }

    merged
}

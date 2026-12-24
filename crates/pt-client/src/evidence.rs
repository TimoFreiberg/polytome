//! Per-session tool-touch evidence merging, rewind truncation, and helpers.

use std::collections::HashMap;

use pt_bridge::EvidenceEntry;

/// Truncate an evidence log so only entries belonging to surviving logical turns remain.
///
/// `surviving_turns` is the ordered list of `(logical_turn_index, prompt_id)` for all surviving
/// turns in the session (including compact identity metadata retained for turns evicted from
/// memory):
/// - If `surviving_turns` is empty, all entries are removed.
/// - Any entry with `turn_index > max_surviving_turn_index` (rewound away) is removed.
/// - Any entry (main-agent or subagent) whose `prompt_id` conflicts with the surviving turn at
///   the same `turn_index` (e.g., after rewind + re-prompt, even when that replacement turn was
///   subsequently evicted from memory) is removed.
/// - Entries from earlier turns whose `turn_index` is absent from `surviving_turns` (for callers
///   passing only a retained suffix) remain intact when `turn_index <= max_surviving_turn_index`.
pub fn truncate_evidence_for_turns(
    entries: Vec<EvidenceEntry>,
    surviving_turns: &[(u64, Option<String>)],
) -> Vec<EvidenceEntry> {
    let Some(max_surviving_turn_index) = surviving_turns.iter().map(|(idx, _)| *idx).max() else {
        return Vec::new();
    };
    let prompt_by_turn: HashMap<u64, Option<&str>> = surviving_turns
        .iter()
        .map(|(idx, pid)| (*idx, pid.as_deref()))
        .collect();

    entries
        .into_iter()
        .filter(|entry| {
            if entry.turn_index > max_surviving_turn_index {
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

#[cfg(test)]
mod tests {
    use super::*;
    use pt_bridge::EvidenceKind;

    fn ev(call_id: &str, prompt_id: Option<&str>, turn_index: u64, path: &str) -> EvidenceEntry {
        EvidenceEntry {
            call_id: Some(call_id.to_string()),
            prompt_id: prompt_id.map(str::to_string),
            turn_index,
            kind: EvidenceKind::Edit,
            abs_path: path.to_string(),
            diff_preview: None,
            subagent_id: None,
        }
    }

    #[test]
    fn truncate_evidence_uses_logical_turn_indices_after_eviction() {
        // Turns 0..2 were evicted; turns 3, 4, 5 are retained.
        let surviving = vec![
            (3, Some("p4".to_string())),
            (4, Some("p5".to_string())),
            (5, Some("p6".to_string())),
        ];
        let entries = vec![
            ev("c0", Some("p1"), 0, "/repo/evicted.rs"),
            ev("c3", Some("p4"), 3, "/repo/retained-3.rs"),
            ev("c4-promptless", None, 4, "/repo/retained-4.rs"),
            ev("c5-match", Some("p6"), 5, "/repo/retained-5.rs"),
            ev("c5-conflict", Some("p6-old"), 5, "/repo/rewound-conflict.rs"),
            ev("c6-past-end", Some("p7"), 6, "/repo/rewound-tail.rs"),
        ];

        let kept = truncate_evidence_for_turns(entries, &surviving);
        let kept_ids: Vec<&str> = kept
            .iter()
            .filter_map(|e| e.call_id.as_deref())
            .collect();
        assert_eq!(kept_ids, vec!["c0", "c3", "c4-promptless", "c5-match"]);

        // Empty surviving_turns drops all evidence (e.g. rewind to turn 0).
        assert!(truncate_evidence_for_turns(kept, &[]).is_empty());
    }

    #[test]
    fn merge_reopened_evidence_drops_rewound_subagent_entries_on_evicted_turns() {
        // Full surviving turn identities include evicted turns 0..=2 and retained turns 3..=4.
        // Turn 1 was rewound and re-prompted offline (`p1-old` -> `p1-new`) before eviction.
        let surviving = vec![
            (0, Some("p0".to_string())),
            (1, Some("p1-new".to_string())),
            (2, Some("p2-new".to_string())),
            (3, Some("p3".to_string())),
            (4, Some("p4".to_string())),
        ];

        let mut valid_evicted_subagent = ev("sub-t0", Some("p0"), 0, "/repo/t0-sub.rs");
        valid_evicted_subagent.subagent_id = Some("sub-0".to_string());

        let mut stale_evicted_subagent = ev("sub-t1-old", Some("p1-old"), 1, "/repo/t1-old-sub.rs");
        stale_evicted_subagent.subagent_id = Some("sub-1".to_string());

        let mut valid_replaced_subagent = ev("sub-t1-new", Some("p1-new"), 1, "/repo/t1-new-sub.rs");
        valid_replaced_subagent.subagent_id = Some("sub-2".to_string());

        let persisted = vec![
            valid_evicted_subagent,
            stale_evicted_subagent,
            valid_replaced_subagent,
        ];
        let fresh = vec![ev("main-t4", Some("p4"), 4, "/repo/t4-main.rs")];

        let merged = merge_reopened_evidence(persisted, fresh, &surviving, false);
        let merged_ids: Vec<&str> = merged
            .iter()
            .filter_map(|e| e.call_id.as_deref())
            .collect();
        assert_eq!(merged_ids, vec!["sub-t0", "sub-t1-new", "main-t4"]);
    }
}

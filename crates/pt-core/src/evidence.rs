//! Per-session tool-touch evidence merging, rewind truncation, and helpers.

use std::collections::HashMap;

use pt_bridge::EvidenceEntry;

/// Truncate an evidence log so only entries belonging to `surviving_turns` remain.
///
/// `surviving_turns` is the ordered list of `(turn_index, prompt_id)` currently present in the
/// session transcript. Any entry with `turn_index >= surviving_turns.len()` is removed, and any
/// main-agent entry whose `prompt_id` conflicts with the surviving turn at the same `turn_index`
/// (e.g., after rewind + re-prompt) is also removed.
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
            if entry.subagent_id.is_none() {
                if let (Some(entry_pid), Some(Some(surviving_pid))) = (
                    entry.prompt_id.as_deref(),
                    prompt_by_turn.get(&entry.turn_index),
                ) {
                    if entry_pid != *surviving_pid {
                        return false;
                    }
                }
            }
            true
        })
        .collect()
}

fn entries_match(a: &EvidenceEntry, b: &EvidenceEntry) -> bool {
    if let (Some(call_a), Some(call_b)) = (&a.call_id, &b.call_id) {
        return call_a == call_b;
    }
    a.prompt_id == b.prompt_id
        && a.turn_index == b.turn_index
        && a.kind == b.kind
        && a.abs_path == b.abs_path
        && a.subagent_id == b.subagent_id
}

/// Merge persisted session evidence with freshly hydrated baseline evidence on session reopen
/// or rewind.
///
/// - Drops any persisted entries past `surviving_turns` (rewind truncation).
/// - Never duplicates entries present in both `persisted` and `fresh`.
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
    use pt_bridge::{DiffPreviewLineSummary, DiffPreviewSummary, EvidenceKind};
    use pt_client::{classify_tool_evidence_kind, normalize_abs_path, parse_diff_preview_value};
    use serde_json::json;

    fn sample_preview(path: &str) -> DiffPreviewSummary {
        DiffPreviewSummary {
            summary: format!("Edited {path} (+1 -1)"),
            old_path: Some(path.to_string()),
            new_path: path.to_string(),
            added_lines: 1,
            removed_lines: 1,
            omitted_line_count: 0,
            lines: vec![
                DiffPreviewLineSummary::Removed {
                    text: "old".to_string(),
                },
                DiffPreviewLineSummary::Added {
                    text: "new".to_string(),
                },
            ],
        }
    }

    #[test]
    fn normalizes_relative_and_dotdot_paths_against_active_cwd() {
        assert_eq!(
            normalize_abs_path("generated.md", "/tmp/repo/.workspaces/a").as_deref(),
            Some("/tmp/repo/.workspaces/a/generated.md")
        );
        assert_eq!(
            normalize_abs_path("../notes.md", "/tmp/repo/.workspaces/a").as_deref(),
            Some("/tmp/repo/.workspaces/notes.md")
        );
        assert_eq!(
            normalize_abs_path("/tmp/repo/./src/../src/obsolete.ts", "/tmp/repo").as_deref(),
            Some("/tmp/repo/src/obsolete.ts")
        );
        assert_eq!(normalize_abs_path("   ", "/tmp/repo"), None);
    }

    #[test]
    fn classifies_builtin_file_and_cwd_tools_and_excludes_shell_tools() {
        assert_eq!(classify_tool_evidence_kind("file_write"), Some(EvidenceKind::Write));
        assert_eq!(
            classify_tool_evidence_kind("file_edit_search_replace"),
            Some(EvidenceKind::Edit)
        );
        assert_eq!(classify_tool_evidence_kind("file_delete"), Some(EvidenceKind::Delete));
        assert_eq!(classify_tool_evidence_kind("file_read"), Some(EvidenceKind::Read));
        assert_eq!(classify_tool_evidence_kind("pushd"), Some(EvidenceKind::Cwd));
        assert_eq!(classify_tool_evidence_kind("popd"), Some(EvidenceKind::Cwd));
        assert_eq!(classify_tool_evidence_kind("shell_exec"), None);
        assert_eq!(classify_tool_evidence_kind("shell_monitor"), None);
        assert_eq!(classify_tool_evidence_kind("shell_service"), None);
    }

    #[test]
    fn parses_diff_preview_only_when_present() {
        let payload = json!({
            "diff_preview": {
                "summary": "Edited notes.md (+1 -1)",
                "old_path": "notes.md",
                "new_path": "notes.md",
                "omitted_line_count": 2,
                "lines": [
                    { "hunk": { "old_start": 1, "old_len": 2, "new_start": 1, "new_len": 2 } },
                    { "context": "# Notes" },
                    { "removed": "Status: draft" },
                    { "added": "Status: done" }
                ]
            }
        });
        let parsed = parse_diff_preview_value(&payload).expect("parses diff_preview");
        assert_eq!(parsed.added_lines, 1);
        assert_eq!(parsed.removed_lines, 1);
        assert_eq!(parsed.omitted_line_count, 2);
        assert_eq!(parsed.lines.len(), 4);

        // Plain text live_display must never fabricate a diff preview.
        assert!(parse_diff_preview_value(&json!({ "text": "Wrote 10 bytes" })).is_none());
    }

    #[test]
    fn merge_reopened_preserves_diff_preview_and_subagent_without_duplicates_and_truncates_rewind() {
        let persisted = vec![
            EvidenceEntry {
                call_id: Some("call-1".to_string()),
                prompt_id: Some("p1".to_string()),
                turn_index: 0,
                kind: EvidenceKind::Edit,
                abs_path: "/tmp/repo/a.rs".to_string(),
                diff_preview: Some(sample_preview("a.rs")),
                subagent_id: None,
            },
            EvidenceEntry {
                call_id: Some("call-sub-1".to_string()),
                prompt_id: Some("p1-sub".to_string()),
                turn_index: 0,
                kind: EvidenceKind::Write,
                abs_path: "/tmp/repo/sub.rs".to_string(),
                diff_preview: Some(sample_preview("sub.rs")),
                subagent_id: Some("sub-alpha".to_string()),
            },
            EvidenceEntry {
                call_id: Some("call-2".to_string()),
                prompt_id: Some("p2".to_string()),
                turn_index: 1,
                kind: EvidenceKind::Delete,
                abs_path: "/tmp/repo/b.rs".to_string(),
                diff_preview: Some(sample_preview("b.rs")),
                subagent_id: None,
            },
        ];

        // Reopen where checkpointed history lacked diff_preview and turn 1 was rewound away.
        let fresh = vec![EvidenceEntry {
            call_id: Some("call-1".to_string()),
            prompt_id: Some("p1".to_string()),
            turn_index: 0,
            kind: EvidenceKind::Edit,
            abs_path: "/tmp/repo/a.rs".to_string(),
            diff_preview: None,
            subagent_id: None,
        }];
        let surviving_turns = vec![(0, Some("p1".to_string()))];

        let merged = merge_reopened_evidence(persisted, fresh, &surviving_turns, true);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].call_id.as_deref(), Some("call-1"));
        assert!(merged[0].diff_preview.is_some(), "preserved persisted diff_preview");
        assert_eq!(merged[1].call_id.as_deref(), Some("call-sub-1"));
        assert_eq!(merged[1].subagent_id.as_deref(), Some("sub-alpha"));
    }
}

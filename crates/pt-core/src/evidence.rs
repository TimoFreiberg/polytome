//! Per-session tool-touch evidence merging, rewind truncation, and helpers.

pub use pt_client::{merge_reopened_evidence, truncate_evidence_for_turns};

#[cfg(test)]
mod tests {
    use super::*;
    use pt_bridge::{DiffPreviewLineSummary, DiffPreviewSummary, EvidenceEntry, EvidenceKind};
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
                prompt_id: Some("p1".to_string()),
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

    #[test]
    fn merge_reopened_drops_subagent_evidence_from_rewound_and_reprompted_turn() {
        let persisted = vec![
            EvidenceEntry {
                call_id: Some("c1".to_string()),
                prompt_id: Some("p1".to_string()),
                turn_index: 0,
                kind: EvidenceKind::Write,
                abs_path: "/tmp/repo/a.rs".to_string(),
                diff_preview: None,
                subagent_id: None,
            },
            EvidenceEntry {
                call_id: Some("c2".to_string()),
                prompt_id: Some("p2".to_string()),
                turn_index: 1,
                kind: EvidenceKind::Edit,
                abs_path: "/tmp/repo/b.rs".to_string(),
                diff_preview: None,
                subagent_id: None,
            },
            EvidenceEntry {
                call_id: Some("s1".to_string()),
                prompt_id: Some("p2".to_string()),
                turn_index: 1,
                kind: EvidenceKind::Write,
                abs_path: "/tmp/repo/sub.rs".to_string(),
                diff_preview: Some(sample_preview("sub.rs")),
                subagent_id: Some("sub-x".to_string()),
            },
        ];
        let fresh = vec![
            EvidenceEntry {
                call_id: Some("c1".to_string()),
                prompt_id: Some("p1".to_string()),
                turn_index: 0,
                kind: EvidenceKind::Write,
                abs_path: "/tmp/repo/a.rs".to_string(),
                diff_preview: None,
                subagent_id: None,
            },
            EvidenceEntry {
                call_id: Some("c3".to_string()),
                prompt_id: Some("p3".to_string()),
                turn_index: 1,
                kind: EvidenceKind::Write,
                abs_path: "/tmp/repo/c.rs".to_string(),
                diff_preview: None,
                subagent_id: None,
            },
        ];
        let surviving_turns = vec![(0, Some("p1".to_string())), (1, Some("p3".to_string()))];

        let merged = merge_reopened_evidence(persisted, fresh, &surviving_turns, false);
        let call_ids: Vec<Option<&str>> = merged.iter().map(|e| e.call_id.as_deref()).collect();
        assert_eq!(call_ids, vec![Some("c1"), Some("c3")]);
        assert!(merged.iter().all(|e| e.subagent_id.is_none()));
    }

    #[test]
    fn merge_reopened_distinguishes_main_and_subagent_sharing_call_id() {
        let persisted = vec![
            EvidenceEntry {
                call_id: Some("call_0".to_string()),
                prompt_id: Some("p1".to_string()),
                turn_index: 0,
                kind: EvidenceKind::Write,
                abs_path: "/tmp/repo/a.rs".to_string(),
                diff_preview: Some(sample_preview("a.rs")),
                subagent_id: None,
            },
            EvidenceEntry {
                call_id: Some("call_0".to_string()),
                prompt_id: Some("p1".to_string()),
                turn_index: 0,
                kind: EvidenceKind::Write,
                abs_path: "/tmp/repo/sub.rs".to_string(),
                diff_preview: Some(sample_preview("sub.rs")),
                subagent_id: Some("sub-x".to_string()),
            },
        ];
        let fresh = vec![EvidenceEntry {
            call_id: Some("call_0".to_string()),
            prompt_id: Some("p1".to_string()),
            turn_index: 0,
            kind: EvidenceKind::Write,
            abs_path: "/tmp/repo/a.rs".to_string(),
            diff_preview: None,
            subagent_id: None,
        }];
        let surviving_turns = vec![(0, Some("p1".to_string()))];

        let merged = merge_reopened_evidence(persisted, fresh, &surviving_turns, false);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].abs_path, "/tmp/repo/a.rs");
        assert_eq!(merged[0].subagent_id, None);
        assert_eq!(
            merged[0].diff_preview.as_ref().map(|d| d.new_path.as_str()),
            Some("a.rs")
        );
        assert_eq!(merged[1].abs_path, "/tmp/repo/sub.rs");
        assert_eq!(merged[1].subagent_id.as_deref(), Some("sub-x"));
        assert_eq!(
            merged[1].diff_preview.as_ref().map(|d| d.new_path.as_str()),
            Some("sub.rs")
        );
    }
}

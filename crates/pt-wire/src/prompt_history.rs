//! Upstream Polytoken (`v0.10.4`+) per-project prompt history wire format & path key derivation.
//!
//! Matches `polytoken-cli/src/tui/prompt_history.rs` byte-for-byte.

use std::path::Path;

use serde::{Deserialize, Serialize};

pub const PROMPT_HISTORY_DIR_NAME: &str = "prompt_history";
pub const PROMPT_HISTORY_FILE_NAME: &str = "prompt_prompt.txt";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptHistoryKind {
    Prompt,
    Command,
    Slash,
}

/// Exact upstream Polytoken `v0.10.4` `PromptHistoryRecordV2` NDJSON record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PromptHistoryRecordV2 {
    pub text: String,
    pub kind: PromptHistoryKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_shared: Option<bool>,
    pub seq: u64,
}

/// Exact upstream Polytoken `v0.10.4` `project_history_key` derivation
/// (`polytoken-cli/src/tui/prompt_history.rs:535-554`).
///
/// Collapses consecutive separators and non-ASCII-alphanumeric/non-`._-` characters into a single
/// `_`, trims leading and trailing `_`, and falls back to `"root"` when empty.
pub fn project_history_key(project_path: &Path) -> String {
    let mut key = String::new();
    for ch in project_path.to_string_lossy().chars() {
        if ch == std::path::MAIN_SEPARATOR || ch == '/' || ch == '\\' {
            if !key.ends_with('_') {
                key.push('_');
            }
        } else if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
            key.push(ch);
        } else if !key.ends_with('_') {
            key.push('_');
        }
    }
    key = key.trim_matches('_').to_owned();
    if key.is_empty() {
        "root".to_owned()
    } else {
        key
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_history_record_v2_matches_upstream_ndjson_bytes() {
        let prompt_rec = PromptHistoryRecordV2 {
            text: "Inspect crate layout".to_string(),
            kind: PromptHistoryKind::Prompt,
            command_shared: None,
            seq: 0,
        };
        let prompt_line = serde_json::to_string(&prompt_rec).expect("serialize prompt record");
        assert_eq!(
            prompt_line,
            r#"{"text":"Inspect crate layout","kind":"prompt","seq":0}"#
        );
        assert_eq!(
            serde_json::from_str::<PromptHistoryRecordV2>(&prompt_line)
                .expect("deserialize prompt record"),
            prompt_rec
        );

        let multiline_rec = PromptHistoryRecordV2 {
            text: "Line one\nLine two".to_string(),
            kind: PromptHistoryKind::Prompt,
            command_shared: None,
            seq: 1,
        };
        assert_eq!(
            serde_json::to_string(&multiline_rec).expect("serialize multiline"),
            r#"{"text":"Line one\nLine two","kind":"prompt","seq":1}"#
        );

        let cmd_rec = PromptHistoryRecordV2 {
            text: "cargo test".to_string(),
            kind: PromptHistoryKind::Command,
            command_shared: Some(true),
            seq: 2,
        };
        let cmd_line = serde_json::to_string(&cmd_rec).expect("serialize command record");
        assert_eq!(
            cmd_line,
            r#"{"text":"cargo test","kind":"command","command_shared":true,"seq":2}"#
        );
        assert_eq!(
            serde_json::from_str::<PromptHistoryRecordV2>(&cmd_line)
                .expect("deserialize command record"),
            cmd_rec
        );

        let slash_rec = PromptHistoryRecordV2 {
            text: "/model".to_string(),
            kind: PromptHistoryKind::Slash,
            command_shared: None,
            seq: 3,
        };
        assert_eq!(
            serde_json::to_string(&slash_rec).expect("serialize slash record"),
            r#"{"text":"/model","kind":"slash","seq":3}"#
        );

        // Unknown fields must fail closed (deny_unknown_fields).
        let unknown_field = r#"{"text":"future","kind":"prompt","seq":4,"v3_meta":true}"#;
        assert!(serde_json::from_str::<PromptHistoryRecordV2>(unknown_field).is_err());
    }

    #[test]
    fn project_history_key_matches_upstream_edge_cases() {
        assert_eq!(project_history_key(Path::new("/")), "root");
        assert_eq!(project_history_key(Path::new("///")), "root");
        assert_eq!(project_history_key(Path::new("___")), "root");
        assert_eq!(project_history_key(Path::new("/Users/timo")), "Users_timo");
        assert_eq!(
            project_history_key(Path::new("/Users/timo/.local/share/polytoken")),
            "Users_timo_.local_share_polytoken"
        );
        assert_eq!(
            project_history_key(Path::new("/Users/timo/src/pantoken/.workspaces/issue-43")),
            "Users_timo_src_pantoken_.workspaces_issue-43"
        );
        assert_eq!(
            project_history_key(Path::new("/Users/timo/projects/foo_")),
            "Users_timo_projects_foo"
        );
        assert_eq!(
            project_history_key(Path::new("/Users/timo/My  Project")),
            "Users_timo_My_Project"
        );
        assert_eq!(project_history_key(Path::new("/tmp/a//b")), "tmp_a_b");
    }
}

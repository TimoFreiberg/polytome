use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

use pt_bridge::ArtifactEntry;
use regex::Regex;

use crate::reducer::artifact_kind_for_extension;

/// Index path candidates independently of the filesystem. An artifact may only
/// appear on a later refresh, after its turn has left the transcript window.
#[derive(Default)]
pub(crate) struct ScratchMentions {
    paths: HashSet<PathBuf>,
}

impl ScratchMentions {
    pub fn index<'a>(
        &mut self,
        prose: impl Iterator<Item = &'a str>,
        answer: Option<&str>,
    ) -> bool {
        let before = self.paths.len();
        for text in prose {
            self.scan(text, false);
        }
        if let Some(text) = answer {
            self.scan(text, true);
        }
        self.paths.len() != before
    }

    fn scan(&mut self, text: &str, final_answer: bool) {
        static REFERENCES: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r#"(?s)<agent-embed\s+(?:[^>]*?\s)?src\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>"#,
                r#"|!?\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)"#,
            )).unwrap()
        });
        let mut start = 0;
        for captures in REFERENCES.captures_iter(text) {
            let reference = captures.get(0).unwrap();
            if final_answer {
                self.scan_plain(&text[start..reference.start()]);
            }
            if let Some(path) = captures.iter().skip(1).flatten().next() {
                self.insert(path.as_str());
            }
            start = reference.end();
        }
        if final_answer {
            self.scan_plain(&text[start..]);
        }
    }

    fn scan_plain(&mut self, text: &str) {
        for (i, part) in text.split('`').enumerate() {
            if i % 2 == 1 {
                self.insert(part);
            } else {
                for word in part.split_whitespace() {
                    let path = word.trim_matches(['"', '\'', '(', ')', '[', ']', '<', '>', '*']);
                    self.insert(path.trim_end_matches(['.', ',', ':', ';', '!', '?']));
                }
            }
        }
    }

    fn insert(&mut self, raw: &str) {
        let raw = raw.strip_prefix("file://").unwrap_or(raw);
        let path = Path::new(raw);
        if raw.contains("://")
            || path
                .extension()
                .and_then(|ext| ext.to_str())
                .and_then(artifact_kind_for_extension)
                .is_none()
        {
            return;
        }
        let mut normalized = PathBuf::new();
        for component in path.components() {
            match component {
                Component::CurDir => {}
                Component::ParentDir => {
                    if !normalized.pop() {
                        return;
                    }
                }
                _ => normalized.push(component),
            }
        }
        self.paths.insert(normalized);
    }

    pub fn mark(&self, artifacts: &mut [ArtifactEntry]) {
        for entry in artifacts {
            entry.mentioned = self.paths.contains(Path::new(&entry.path))
                || self.paths.contains(Path::new(&entry.artifact_key));
        }
    }
}

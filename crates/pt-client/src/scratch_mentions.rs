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
                r#"(?is)<agent-embed\s+(?:[^>]*?\s)?src\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>"#,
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
                self.insert(path.as_str(), true);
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
                self.insert(part, false);
            } else {
                for word in part.split_whitespace() {
                    let path = word.trim_matches(['"', '\'', '(', ')', '[', ']', '<', '>', '*']);
                    self.insert(path.trim_end_matches(['.', ',', ':', ';', '!', '?']), false);
                }
            }
        }
    }

    fn insert(&mut self, raw: &str, uri_destination: bool) {
        if let Some(normalized) = normalize_candidate(raw, uri_destination) {
            self.paths.insert(normalized);
        }
    }

    pub fn mark(&self, artifacts: &mut [ArtifactEntry]) {
        for entry in artifacts {
            entry.mentioned = self.paths.contains(Path::new(&entry.path))
                || self.paths.contains(Path::new(&entry.artifact_key));
        }
    }
}

fn normalize_candidate(raw: &str, uri_destination: bool) -> Option<PathBuf> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }

    let decoded = if let Some(rest) = raw
        .get(..7)
        .filter(|prefix| prefix.eq_ignore_ascii_case("file://"))
        .map(|_| &raw[7..])
    {
        let uri_path = if rest
            .get(..10)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("localhost/"))
        {
            &rest[9..]
        } else if rest.starts_with('/') {
            rest
        } else {
            return None;
        };
        let path_part = uri_path.split(['?', '#']).next().unwrap_or_default();
        percent_decode_uri_path(path_part)?
    } else if raw.contains("://") {
        return None;
    } else if uri_destination {
        let path_part = raw.split(['?', '#']).next().unwrap_or_default();
        percent_decode_uri_path(path_part)?
    } else {
        raw.to_string()
    };

    if decoded.is_empty() || decoded.contains('\0') {
        return None;
    }

    let mut normalized = PathBuf::new();
    for component in Path::new(&decoded).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    return None;
                }
            }
            _ => normalized.push(component),
        }
    }

    normalized
        .extension()
        .and_then(|ext| ext.to_str())
        .and_then(artifact_kind_for_extension)?;

    Some(normalized)
}

fn percent_decode_uri_path(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex_value(bytes[i + 1]), hex_value(bytes[i + 2])) {
                out.push((high << 4) | low);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).ok()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use pt_bridge::{ArtifactEntry, ArtifactKind, ArtifactSource};

    use super::ScratchMentions;

    fn artifact(scratch: &str, key: &str, kind: ArtifactKind) -> ArtifactEntry {
        ArtifactEntry {
            artifact_key: key.to_string(),
            mentioned: false,
            kind,
            title: key.to_string(),
            path: format!("{scratch}/{key}"),
            source: ArtifactSource::Scratch,
            updated_at_ms: None,
        }
    }

    #[test]
    fn normalizes_local_file_uri_markdown_links_and_bare_uris() {
        let scratch = "/tmp/session/scratch";
        let mut mentions = ScratchMentions::default();
        mentions.index(
            [
                format!("[report](file://{scratch}/out/a%20b.md#L2)").as_str(),
                format!("[plus](FILE://LOCALHOST{scratch}/out/a+b%20c.md?x=1#L5)").as_str(),
            ]
            .into_iter(),
            Some(&format!(
                "See file://localhost{scratch}/out/d%20e.md?foo=1#L10."
            )),
        );

        let mut artifacts = vec![
            artifact(scratch, "out/a b.md", ArtifactKind::Markdown),
            artifact(scratch, "out/a%20b.md", ArtifactKind::Markdown),
            artifact(scratch, "out/a+b c.md", ArtifactKind::Markdown),
            artifact(scratch, "out/d e.md", ArtifactKind::Markdown),
        ];
        mentions.mark(&mut artifacts);

        assert!(artifacts[0].mentioned);
        assert!(!artifacts[1].mentioned);
        assert!(artifacts[2].mentioned);
        assert!(artifacts[3].mentioned);
    }

    #[test]
    fn normalizes_agent_embed_relative_and_file_uri_destinations() {
        let scratch = "/tmp/session/scratch";
        let mut mentions = ScratchMentions::default();
        mentions.index(
            [
                r#"<agent-embed src="out/my%20chart.html#top" />"#,
                format!(r#"<agent-embed src="file://{scratch}/out/second%20chart.html?v=1#main" />"#)
                    .as_str(),
                format!(
                    r#"<agent-embed src='file://localhost{scratch}/out/third%20chart.html' />"#
                )
                .as_str(),
            ]
            .into_iter(),
            None,
        );

        let mut artifacts = vec![
            artifact(scratch, "out/my chart.html", ArtifactKind::Html),
            artifact(scratch, "out/second chart.html", ArtifactKind::Html),
            artifact(scratch, "out/third chart.html", ArtifactKind::Html),
        ];
        mentions.mark(&mut artifacts);

        assert!(artifacts.iter().all(|entry| entry.mentioned));
    }

    #[test]
    fn rejects_remote_file_uri_authorities() {
        let scratch = "/tmp/session/scratch";
        let mut mentions = ScratchMentions::default();
        mentions.index(
            [
                format!("[remote](file://remote-host{scratch}/out/report.md#L2)").as_str(),
                format!(r#"<agent-embed src="file://remote-host{scratch}/out/chart.html" />"#)
                    .as_str(),
                format!("[port](file://localhost:8080{scratch}/out/report.md)").as_str(),
            ]
            .into_iter(),
            Some(&format!(
                "Ignore file://remote-host{scratch}/out/report.md?foo=1#L10"
            )),
        );

        let mut artifacts = vec![
            artifact(scratch, "out/report.md", ArtifactKind::Markdown),
            artifact(scratch, "out/chart.html", ArtifactKind::Html),
            artifact(
                scratch,
                &format!("remote-host{scratch}/out/report.md"),
                ArtifactKind::Markdown,
            ),
        ];
        mentions.mark(&mut artifacts);

        assert!(artifacts.iter().all(|entry| !entry.mentioned));
    }

    #[test]
    fn preserves_literal_percent_in_plain_filesystem_paths() {
        let scratch = "/tmp/session/scratch";
        let mut mentions = ScratchMentions::default();
        mentions.index(
            std::iter::empty(),
            Some("Wrote `out/a%20b.md` and out/100%_summary.md."),
        );

        let mut artifacts = vec![
            artifact(scratch, "out/a%20b.md", ArtifactKind::Markdown),
            artifact(scratch, "out/a b.md", ArtifactKind::Markdown),
            artifact(scratch, "out/100%_summary.md", ArtifactKind::Markdown),
        ];
        mentions.mark(&mut artifacts);

        assert!(artifacts[0].mentioned);
        assert!(!artifacts[1].mentioned);
        assert!(artifacts[2].mentioned);
    }
}

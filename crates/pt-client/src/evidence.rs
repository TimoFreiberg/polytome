//! Per-session tool-touch evidence merging, rewind truncation, and helpers.

use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};

use pt_bridge::{EvidenceEntry, EvidenceKind};

const MAX_SYMLINK_HOPS: usize = 32;

fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(normalized.components().next_back(), Some(Component::Normal(_))) {
                    normalized.pop();
                } else if !normalized.is_absolute() {
                    normalized.push(component.as_os_str());
                }
            }
            Component::Normal(seg) => normalized.push(seg),
        }
    }
    normalized
}

fn is_windows_drive_path(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

enum OwnedComponent {
    Prefix(OsString),
    RootDir,
    CurDir,
    ParentDir,
    Normal(OsString),
}

fn push_components_front(queue: &mut VecDeque<OwnedComponent>, path: &Path) {
    let comps: Vec<OwnedComponent> = path
        .components()
        .map(|comp| match comp {
            Component::Prefix(prefix) => OwnedComponent::Prefix(prefix.as_os_str().to_os_string()),
            Component::RootDir => OwnedComponent::RootDir,
            Component::CurDir => OwnedComponent::CurDir,
            Component::ParentDir => OwnedComponent::ParentDir,
            Component::Normal(seg) => OwnedComponent::Normal(seg.to_os_string()),
        })
        .collect();
    for comp in comps.into_iter().rev() {
        queue.push_front(comp);
    }
}

/// Resolve an absolute local filesystem path in true filesystem order, resolving symlinks
/// component-by-component before applying parent (`..`) traversals, including when the leaf
/// or intermediate directories do not exist or when following dangling symlinks.
///
/// Returns `None` if `abs_path` is not absolute or exceeds the symlink hop limit.
pub fn resolve_local_canonical_path(abs_path: &Path) -> Option<PathBuf> {
    if !abs_path.is_absolute() {
        return None;
    }
    if let Ok(canon) = std::fs::canonicalize(abs_path) {
        return Some(canon);
    }

    let mut queue = VecDeque::new();
    push_components_front(&mut queue, abs_path);

    let mut resolved = PathBuf::new();
    let mut hops = 0usize;

    while let Some(comp) = queue.pop_front() {
        match comp {
            OwnedComponent::Prefix(prefix) => {
                resolved.push(prefix);
            }
            OwnedComponent::RootDir => {
                resolved.push(std::path::MAIN_SEPARATOR_STR);
            }
            OwnedComponent::CurDir => {}
            OwnedComponent::ParentDir => {
                if matches!(resolved.components().next_back(), Some(Component::Normal(_))) {
                    resolved.pop();
                }
            }
            OwnedComponent::Normal(seg) => {
                resolved.push(&seg);
                if let Ok(meta) = std::fs::symlink_metadata(&resolved) {
                    if meta.file_type().is_symlink() {
                        if hops >= MAX_SYMLINK_HOPS {
                            return None;
                        }
                        hops += 1;
                        let target = std::fs::read_link(&resolved).ok()?;
                        if target.is_absolute() {
                            resolved.clear();
                        } else {
                            resolved.pop();
                        }
                        push_components_front(&mut queue, &target);
                    } else if let Ok(canon) = std::fs::canonicalize(&resolved) {
                        resolved = canon;
                    }
                }
            }
        }
    }

    if resolved.as_os_str().is_empty() {
        None
    } else {
        Some(resolved)
    }
}

/// Project-root containment checker for review/overview eligibility.
///
/// For local sessions (`host_id == "local"`) whose `project_path` exists on disk as a directory,
/// resolves target paths via `std::fs::canonicalize` (falling back to the nearest existing
/// ancestor for missing/deleted targets, and following dangling symlinks) so that files inside
/// directory symlinks escaping the project root or symlinked files pointing outside the project
/// root are excluded while legitimate deleted in-project files remain eligible.
///
/// For remote sessions (`host_id != "local"`) or when `project_path` does not exist on local
/// disk (e.g. synthetic test paths), falls back to lexical containment against `project_path`.
#[derive(Debug, Clone)]
pub struct ProjectContainment {
    lexical_root: Option<PathBuf>,
    canonical_root: Option<PathBuf>,
}

impl ProjectContainment {
    pub fn new(host_id: &str, project_path: &str) -> Self {
        let trimmed = project_path.trim();
        let lexical_root = if !trimmed.is_empty() && Path::new(trimmed).is_absolute() {
            Some(normalize_lexical_path(Path::new(trimmed)))
        } else {
            None
        };
        let canonical_root = if host_id.trim() == "local" {
            lexical_root
                .as_ref()
                .and_then(|root| std::fs::canonicalize(root).ok())
                .filter(|canon| canon.is_dir())
        } else {
            None
        };
        Self {
            lexical_root,
            canonical_root,
        }
    }

    /// Returns `true` if filesystem-backed containment is active for this session (i.e. local
    /// session whose project root exists on disk as a directory).
    pub fn has_local_root(&self) -> bool {
        self.canonical_root.is_some()
    }

    /// Join `raw` onto `active_cwd` and resolve it into a clean absolute path.
    ///
    /// For local sessions whose project root exists on disk, resolves the original cwd-joined
    /// path component-by-component on the filesystem BEFORE any lexical `..` collapsing so
    /// symlink traversals such as `link/../note` follow `link` first. Results inside the
    /// project root are rebased onto `lexical_root` so paths preserve the session's configured
    /// project root prefix.
    ///
    /// For remote sessions or synthetic non-existent project roots, falls back to pure lexical
    /// normalization.
    pub fn resolve_abs_path(&self, raw: &str, active_cwd: &str) -> Option<String> {
        let trimmed = raw.trim();
        if trimmed.is_empty()
            || trimmed.contains('\0')
            || trimmed.starts_with('\\')
            || is_windows_drive_path(trimmed)
        {
            return None;
        }
        let raw_path = Path::new(trimmed);
        let combined = if raw_path.is_absolute() {
            raw_path.to_path_buf()
        } else {
            let base = active_cwd.trim();
            if base.is_empty() || !Path::new(base).is_absolute() {
                return None;
            }
            Path::new(base).join(raw_path)
        };

        if let (Some(canon_root), Some(lex_root)) = (&self.canonical_root, &self.lexical_root) {
            let resolved = resolve_local_canonical_path(&combined)?;
            let out = if let Ok(rel) = resolved.strip_prefix(canon_root) {
                if rel.as_os_str().is_empty() {
                    lex_root.clone()
                } else {
                    lex_root.join(rel)
                }
            } else {
                resolved
            };
            let out_str = out.to_string_lossy().into_owned();
            return if out_str.is_empty() { None } else { Some(out_str) };
        }

        let out = normalize_lexical_path(&combined)
            .to_string_lossy()
            .into_owned();
        if out.is_empty() {
            None
        } else {
            Some(out)
        }
    }

    /// Strip `lexical_root` from an already-resolved absolute path, returning a non-empty
    /// POSIX-normalized project-relative path, or `None` if `abs_path` is not strictly inside
    /// `lexical_root`.
    pub fn strip_project_root(&self, abs_path: &str) -> Option<String> {
        let lex_root = self.lexical_root.as_ref()?;
        let rel = Path::new(abs_path).strip_prefix(lex_root).ok()?;
        let mut segments = Vec::new();
        for comp in rel.components() {
            match comp {
                Component::Normal(seg) => segments.push(seg.to_string_lossy()),
                _ => return None,
            }
        }
        if segments.is_empty() {
            None
        } else {
            Some(segments.join("/"))
        }
    }

    /// Returns `true` iff `raw_path` should be retained by Rust-side containment filtering.
    ///
    /// Only enforces filesystem canonicalization containment when the session is local and the
    /// project root exists on local disk. For remote sessions or synthetic/non-existent project
    /// roots, returns `true` so lexical containment falls back to the UI without breaking
    /// in-memory synthetic tests.
    pub fn is_allowed_for_session(&self, raw_path: &str) -> bool {
        if self.canonical_root.is_none() {
            return true;
        }
        self.is_contained(raw_path)
    }

    /// Returns `true` iff `raw_path` stays strictly inside the project root.
    pub fn is_contained(&self, raw_path: &str) -> bool {
        let trimmed = raw_path.trim();
        if trimmed.is_empty()
            || trimmed.contains('\0')
            || trimmed.starts_with('\\')
            || is_windows_drive_path(trimmed)
        {
            return false;
        }

        let raw = Path::new(trimmed);
        if !raw.is_absolute() {
            let mut rel_segments = Vec::new();
            for comp in raw.components() {
                match comp {
                    Component::CurDir => {}
                    Component::ParentDir => {
                        if rel_segments.pop().is_none() {
                            return false;
                        }
                    }
                    Component::Normal(seg) => rel_segments.push(seg),
                    Component::RootDir | Component::Prefix(_) => return false,
                }
            }
            if rel_segments.is_empty() {
                return false;
            }
            if let Some(canon_root) = &self.canonical_root {
                let candidate = canon_root.join(raw);
                let Some(resolved) = resolve_local_canonical_path(&candidate) else {
                    return false;
                };
                return resolved.starts_with(canon_root) && resolved != *canon_root;
            }
            return true;
        }

        let Some(lex_root) = &self.lexical_root else {
            return false;
        };
        if let Some(canon_root) = &self.canonical_root {
            let Some(resolved) = resolve_local_canonical_path(raw) else {
                return false;
            };
            return resolved.starts_with(canon_root) && resolved != *canon_root;
        }

        let norm = normalize_lexical_path(raw);
        norm.starts_with(lex_root) && norm != *lex_root
    }
}

/// Filter review/overview evidence entries to those contained within the session's project root.
///
/// `EvidenceKind::Cwd` entries are preserved for working-directory tracking (they are never shown
/// as review/overview items).
pub fn filter_contained_evidence(
    entries: &[EvidenceEntry],
    host_id: &str,
    project_path: &str,
) -> Vec<EvidenceEntry> {
    let containment = ProjectContainment::new(host_id, project_path);
    if !containment.has_local_root() {
        return entries.to_vec();
    }
    entries
        .iter()
        .filter(|entry| {
            entry.kind == EvidenceKind::Cwd || containment.is_contained(&entry.abs_path)
        })
        .cloned()
        .collect()
}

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

    #[test]
    fn containment_falls_back_to_lexical_for_remote_and_synthetic_roots() {
        let synthetic = ProjectContainment::new("local", "/nonexistent/synthetic/repo");
        assert!(synthetic.is_contained("/nonexistent/synthetic/repo/src/lib.rs"));
        assert!(synthetic.is_contained("src/lib.rs"));
        assert!(!synthetic.is_contained("/nonexistent/synthetic/repo"));
        assert!(!synthetic.is_contained("/nonexistent/synthetic/repo-other/lib.rs"));
        assert!(!synthetic.is_contained("/etc/passwd"));
        assert!(!synthetic.is_contained("../outside.rs"));

        let remote = ProjectContainment::new("ssh:devbox", "/repo");
        assert!(remote.is_contained("/repo/generated/report.html"));
        assert!(remote.is_contained("generated/report.html"));
        assert!(!remote.is_contained("/tmp/output/report.html"));
        assert!(!remote.is_contained("../outside.html"));
    }

    #[cfg(unix)]
    #[test]
    fn containment_excludes_escaping_symlinks_and_keeps_deleted_in_project_files() {
        use std::os::unix::fs::symlink;
        use std::time::{SystemTime, UNIX_EPOCH};

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let base = std::env::temp_dir().join(format!("pt-containment-test-{nonce}"));
        let repo = base.join("repo");
        let outside = base.join("outside");
        std::fs::create_dir_all(repo.join("src")).expect("create repo/src");
        std::fs::create_dir_all(&outside).expect("create outside");

        // External directory symlink: /repo/generated -> /outside
        symlink(&outside, repo.join("generated")).expect("symlink generated");
        std::fs::write(outside.join("report.html"), "<h1>external</h1>").expect("write report");

        // External file symlink: /repo/escape.html -> /outside/report.html
        symlink(outside.join("report.html"), repo.join("escape.html")).expect("symlink escape");

        // Dangling symlink pointing outside: /repo/dangling_out -> /outside/missing.html
        symlink(outside.join("missing.html"), repo.join("dangling_out"))
            .expect("symlink dangling_out");

        // Internal directory symlink: /repo/alias -> /repo/src
        symlink(repo.join("src"), repo.join("alias")).expect("symlink alias");
        std::fs::write(repo.join("src/live.rs"), "fn live() {}\n").expect("write live.rs");

        // Ordinary in-project file that is created and then deleted
        let deleted = repo.join("src/deleted.rs");
        std::fs::write(&deleted, "fn gone() {}\n").expect("write deleted.rs");
        std::fs::remove_file(&deleted).expect("remove deleted.rs");

        let repo_str = repo.to_string_lossy().to_string();
        let containment = ProjectContainment::new("local", &repo_str);

        // Escaping directory symlink (both existing and missing targets, abs and rel)
        assert!(!containment.is_contained(&repo.join("generated/report.html").to_string_lossy()));
        assert!(!containment.is_contained(&repo.join("generated/missing.html").to_string_lossy()));
        assert!(!containment.is_contained("generated/report.html"));
        assert!(!containment.is_contained("generated/missing.html"));

        // Escaping file symlink and dangling escaping symlink
        assert!(!containment.is_contained(&repo.join("escape.html").to_string_lossy()));
        assert!(!containment.is_contained("escape.html"));
        assert!(!containment.is_contained(&repo.join("dangling_out").to_string_lossy()));
        assert!(!containment.is_contained("dangling_out"));

        // Project root itself is excluded
        assert!(!containment.is_contained(&repo_str));

        // Legitimate live, internal-symlink, and deleted in-project files are included
        assert!(containment.is_contained(&repo.join("src/live.rs").to_string_lossy()));
        assert!(containment.is_contained(&repo.join("alias/live.rs").to_string_lossy()));
        assert!(containment.is_contained(&deleted.to_string_lossy()));
        assert!(containment.is_contained("src/deleted.rs"));
        assert!(containment.is_contained(&repo.join("src/removed_dir/deep.rs").to_string_lossy()));

        // Remote sessions do not consult the local filesystem symlink
        let remote = ProjectContainment::new("ssh:remote-box", &repo_str);
        assert!(remote.is_contained(&repo.join("generated/report.html").to_string_lossy()));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_parent_traversal_resolves_symlinks_before_dotdot() {
        use std::os::unix::fs::symlink;
        use std::time::{SystemTime, UNIX_EPOCH};

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let base = std::env::temp_dir().join(format!("pt-symlink-dotdot-test-{nonce}"));
        let repo = base.join("repo");
        let outside = base.join("outside");
        let outside_subdir = outside.join("subdir");
        std::fs::create_dir_all(repo.join("src")).expect("create repo/src");
        std::fs::create_dir_all(repo.join("lib")).expect("create repo/lib");
        std::fs::create_dir_all(&outside_subdir).expect("create outside/subdir");

        // Existing outside file reached via repo/link/../note
        let outside_note = outside.join("note");
        std::fs::write(&outside_note, "secret").expect("write outside/note");

        // Directory symlinks escaping into /outside/subdir
        symlink(&outside_subdir, repo.join("link")).expect("symlink link");
        symlink(&outside_subdir, repo.join("other_link")).expect("symlink other_link");

        // Dangling symlinks whose targets contain another symlink followed by `..`
        symlink("other_link/../missing_note", repo.join("dangling_escape"))
            .expect("symlink dangling_escape");
        symlink(
            repo.join("other_link/../missing_note"),
            repo.join("dangling_abs_escape"),
        )
        .expect("symlink dangling_abs_escape");

        // Ordinary deleted in-project files
        let deleted_src = repo.join("src/deleted.rs");
        std::fs::write(&deleted_src, "fn gone() {}\n").expect("write src/deleted.rs");
        std::fs::remove_file(&deleted_src).expect("remove src/deleted.rs");
        let deleted_lib = repo.join("lib/deleted.rs");
        std::fs::write(&deleted_lib, "fn gone_lib() {}\n").expect("write lib/deleted.rs");
        std::fs::remove_file(&deleted_lib).expect("remove lib/deleted.rs");

        let canon_repo = std::fs::canonicalize(&repo).expect("canon repo");
        let canon_outside = std::fs::canonicalize(&outside).expect("canon outside");
        let repo_str = repo.to_string_lossy().to_string();
        let containment = ProjectContainment::new("local", &repo_str);

        // 1. Existing target via link/../note resolves to /outside/note and is excluded.
        assert_eq!(
            resolve_local_canonical_path(&repo.join("link/../note")),
            Some(canon_outside.join("note"))
        );
        assert!(!containment.is_contained(&repo.join("link/../note").to_string_lossy()));
        assert!(!containment.is_contained("link/../note"));
        let resolved_existing = containment
            .resolve_abs_path("link/../note", &repo_str)
            .expect("resolve existing");
        assert_eq!(resolved_existing, canon_outside.join("note").to_string_lossy());
        assert!(!containment.is_allowed_for_session(&resolved_existing));

        // 2. Missing target via link/../missing_note resolves to /outside/missing_note and is excluded.
        assert_eq!(
            resolve_local_canonical_path(&repo.join("link/../missing_note")),
            Some(canon_outside.join("missing_note"))
        );
        assert!(!containment.is_contained(&repo.join("link/../missing_note").to_string_lossy()));
        assert!(!containment.is_contained("link/../missing_note"));
        let resolved_missing = containment
            .resolve_abs_path("link/../missing_note", &repo_str)
            .expect("resolve missing");
        assert_eq!(
            resolved_missing,
            canon_outside.join("missing_note").to_string_lossy()
        );
        assert!(!containment.is_allowed_for_session(&resolved_missing));

        // 3. Dangling symlinks targeting other_link/../missing_note resolve outside and are excluded.
        assert_eq!(
            resolve_local_canonical_path(&repo.join("dangling_escape")),
            Some(canon_outside.join("missing_note"))
        );
        assert_eq!(
            resolve_local_canonical_path(&repo.join("dangling_abs_escape")),
            Some(canon_outside.join("missing_note"))
        );
        assert!(!containment.is_contained(&repo.join("dangling_escape").to_string_lossy()));
        assert!(!containment.is_contained("dangling_escape"));
        assert!(!containment.is_contained(&repo.join("dangling_abs_escape").to_string_lossy()));
        assert!(!containment.is_contained("dangling_abs_escape"));

        // 4. Ordinary deleted in-project file and real-dir src/../lib/deleted.rs remain eligible.
        assert_eq!(
            resolve_local_canonical_path(&deleted_src),
            Some(canon_repo.join("src/deleted.rs"))
        );
        assert_eq!(
            resolve_local_canonical_path(&repo.join("src/../lib/deleted.rs")),
            Some(canon_repo.join("lib/deleted.rs"))
        );
        assert!(containment.is_contained(&deleted_src.to_string_lossy()));
        assert!(containment.is_contained("src/deleted.rs"));
        assert!(containment.is_contained(&repo.join("src/../lib/deleted.rs").to_string_lossy()));
        assert!(containment.is_contained("src/../lib/deleted.rs"));
        assert_eq!(
            containment.resolve_abs_path("src/../lib/deleted.rs", &repo_str),
            Some(deleted_lib.to_string_lossy().into_owned())
        );

        // Remote sessions keep lexical fallback.
        let remote = ProjectContainment::new("ssh:devbox", &repo_str);
        assert_eq!(
            remote.resolve_abs_path("link/../note", &repo_str),
            Some(repo.join("note").to_string_lossy().into_owned())
        );
        assert!(remote.is_contained("link/../note"));

        let _ = std::fs::remove_dir_all(&base);
    }
}

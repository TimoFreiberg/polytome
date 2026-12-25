//! Project file search shared between local drafts (`pt-core`) and remote SSH helpers (`pt-ssh-helper`).
//!
//! Filters entries on the host before applying the result limit, honors `include_ignored`,
//! excludes `.git`/`.jj` and symlinks escaping `project_root`, and reports `truncated` when
//! the walk cap is reached before scanning the full tree.

use std::ffi::OsStr;
use std::path::{Component, Path};

use ignore::WalkBuilder;
use pt_bridge::{SearchSessionFilesResponse, SessionSearchEntry, SessionSearchEntryKind};
use pt_fleet::HostFsError;

/// Maximum filesystem entries visited during a single project-file search before marking
/// the response `truncated = true`. Chosen well above 2,500 so medium/large repositories
/// find exact filename matches past the old catalog cutoff while still bounding walk time.
pub const MAX_PROJECT_SEARCH_VISITED: usize = 50_000;

/// Maximum candidate matches retained in memory before periodic rank-pruning.
const MAX_PROJECT_SEARCH_CANDIDATES: usize = 2_000;

/// Default maximum results returned when the caller omits `limit`.
pub const DEFAULT_PROJECT_SEARCH_LIMIT: usize = 8;

/// Upper bound on results returned per search call.
pub const MAX_PROJECT_SEARCH_LIMIT: usize = 200;

fn has_vcs_component(rel: &Path) -> bool {
    rel.components().any(|component| {
        matches!(
            component,
            Component::Normal(name) if name == OsStr::new(".git") || name == OsStr::new(".jj")
        )
    })
}

fn is_subsequence(needle: &str, haystack: &str) -> bool {
    let mut haystack_chars = haystack.chars();
    needle
        .chars()
        .all(|needle_char| haystack_chars.any(|hay_char| hay_char == needle_char))
}

fn matches_query(needle_lower: &str, path: &str) -> bool {
    if needle_lower.is_empty() {
        return true;
    }
    let hay = path.to_ascii_lowercase();
    hay.contains(needle_lower) || is_subsequence(needle_lower, &hay)
}

fn rank_entries(entries: &mut [SessionSearchEntry], needle_lower: &str) {
    entries.sort_by(|a, b| {
        let a_exact = !needle_lower.is_empty() && a.path.to_ascii_lowercase().contains(needle_lower);
        let b_exact = !needle_lower.is_empty() && b.path.to_ascii_lowercase().contains(needle_lower);
        b_exact
            .cmp(&a_exact)
            .then_with(|| a.path.len().cmp(&b.path.len()))
            .then_with(|| a.path.cmp(&b.path))
    });
}

/// Walk `root` on the local filesystem and return ranked file/directory matches for `query`.
///
/// Filtering happens during the walk before `limit` is applied, so exact filenames past
/// 2,500 entries still match. Returns `HostFsError::NotFound` / `NotADirectory` if `root`
/// cannot be opened.
pub fn search_project_files_local(
    root: &Path,
    query: &str,
    include_ignored: bool,
    limit: Option<usize>,
) -> Result<SearchSessionFilesResponse, HostFsError> {
    let canon_root = std::fs::canonicalize(root).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            HostFsError::NotFound(root.display().to_string())
        } else {
            HostFsError::Io(err)
        }
    })?;
    if !canon_root.is_dir() {
        return Err(HostFsError::NotADirectory(root.display().to_string()));
    }

    let max_results = limit
        .unwrap_or(DEFAULT_PROJECT_SEARCH_LIMIT)
        .clamp(1, MAX_PROJECT_SEARCH_LIMIT);
    let needle = query.trim().to_ascii_lowercase();
    let empty_query_cap = max_results.saturating_mul(4);

    let mut entries = Vec::new();
    let mut visited = 0usize;
    let mut truncated = false;

    let mut builder = WalkBuilder::new(&canon_root);
    builder
        .follow_links(false)
        .hidden(!include_ignored)
        .git_ignore(!include_ignored)
        .ignore(!include_ignored)
        .git_exclude(!include_ignored)
        .git_global(false)
        .parents(false)
        .require_git(false)
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(|entry| {
            entry.depth() == 0 || !matches!(entry.file_name().to_str(), Some(".git" | ".jj"))
        });

    for entry in builder.build().flatten() {
        if entry.depth() == 0 {
            continue;
        }
        visited += 1;
        if visited > MAX_PROJECT_SEARCH_VISITED {
            truncated = true;
            break;
        }
        if needle.is_empty() && entries.len() >= empty_query_cap {
            truncated = true;
            break;
        }

        let path = entry.path();
        let is_dir = if entry.path_is_symlink() {
            let Ok(target) = std::fs::canonicalize(path) else {
                continue;
            };
            let Ok(rel_target) = target.strip_prefix(&canon_root) else {
                continue;
            };
            if has_vcs_component(rel_target) {
                continue;
            }
            target.is_dir()
        } else {
            entry.file_type().is_some_and(|ft| ft.is_dir())
        };
        let Ok(rel) = path.strip_prefix(&canon_root) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if matches_query(&needle, &rel_str) {
            entries.push(SessionSearchEntry {
                path: rel_str,
                kind: if is_dir {
                    SessionSearchEntryKind::Dir
                } else {
                    SessionSearchEntryKind::File
                },
            });
            // Keep memory bounded while preserving top-ranked candidates across large trees.
            if !needle.is_empty() && entries.len() >= MAX_PROJECT_SEARCH_CANDIDATES * 2 {
                rank_entries(&mut entries, &needle);
                entries.truncate(MAX_PROJECT_SEARCH_CANDIDATES);
            }
        }
    }

    rank_entries(&mut entries, &needle);
    entries.truncate(max_results);

    Ok(SearchSessionFilesResponse {
        entries,
        truncated,
        unavailable: false,
        unavailable_reason: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn finds_exact_match_beyond_2500_files_and_honors_include_ignored() {
        let root = std::env::temp_dir().join(format!(
            "pt-project-search-{}",
            Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(root.join("bulk")).unwrap();
        std::fs::write(root.join(".gitignore"), "ignored_target.txt\n").unwrap();
        std::fs::write(root.join("ignored_target.txt"), "secret\n").unwrap();
        std::fs::write(root.join(".hidden_env"), "k=v\n").unwrap();

        for i in 0..2600usize {
            std::fs::write(root.join("bulk").join(format!("file_{i:04}.txt")), "x").unwrap();
        }
        std::fs::write(root.join("zzz_after_2500_needle.rs"), "fn main() {}\n").unwrap();

        let res = search_project_files_local(&root, "zzz_after_2500_needle", false, Some(10))
            .expect("search beyond 2500");
        assert!(!res.unavailable);
        assert!(!res.truncated);
        assert_eq!(res.entries.len(), 1);
        assert_eq!(res.entries[0].path, "zzz_after_2500_needle.rs");

        let ignored_off = search_project_files_local(&root, "ignored_target", false, Some(10))
            .expect("search ignored off");
        assert!(ignored_off.entries.is_empty());

        let ignored_on = search_project_files_local(&root, "ignored_target", true, Some(10))
            .expect("search ignored on");
        assert_eq!(ignored_on.entries.len(), 1);
        assert_eq!(ignored_on.entries[0].path, "ignored_target.txt");

        let hidden_off = search_project_files_local(&root, "hidden_env", false, Some(10))
            .expect("search hidden off");
        assert!(hidden_off.entries.is_empty());

        let hidden_on = search_project_files_local(&root, "hidden_env", true, Some(10))
            .expect("search hidden on");
        assert_eq!(hidden_on.entries.len(), 1);
        assert_eq!(hidden_on.entries[0].path, ".hidden_env");

        let _ = std::fs::remove_dir_all(&root);
    }
}

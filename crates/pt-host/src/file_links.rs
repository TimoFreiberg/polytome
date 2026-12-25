//! Rust transcript file-link path resolver.
//!
//! Resolves file link candidates from assistant prose and inline code in priority order:
//! 1. Explicit path (absolute inside `project_root` or explicit relative path with `/`)
//! 2. Originating turn's `write_target` (`Write`/`Edit` evidence for `turn_index`/`prompt_id`)
//! 3. Earlier session touch evidence (`Write`/`Edit`/`Read`, most recent first)
//! 4. Repo root + `.workspaces/*` catalog (`HostFs::catalog`, ties broken by turn `cwd`, then repo root)

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

use pt_bridge::{
    DiffPreviewSummary, EvidenceEntry, EvidenceKind, FileLinkSource, FsCatalogEntry,
    ResolveTranscriptPathsResponse, ResolvedFileTarget, ResolvedTranscriptPath,
};
use pt_fleet::{host_fs_for_host, HostFsError};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedCandidate {
    pub path: String,
    pub line: Option<u32>,
    pub col: Option<u32>,
}

/// Parse a raw link candidate into `(path, line, col)`.
/// Supports `path`, `path:line`, and `path:line:col`.
pub fn parse_candidate(raw: &str) -> Option<ParsedCandidate> {
    let trimmed = raw.trim().trim_matches(|c| matches!(c, '`' | '"' | '\'' | '<' | '>'));
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return None;
    }
    let (path_part, line, col) = split_line_col(trimmed);
    let path_part = path_part.trim();
    (!path_part.is_empty()).then(|| ParsedCandidate {
        path: path_part.to_string(),
        line,
        col,
    })
}

fn parse_literal_candidate(raw: &str) -> Option<ParsedCandidate> {
    if raw.is_empty() || raw.contains('\0') {
        return None;
    }
    Some(ParsedCandidate {
        path: raw.to_string(),
        line: None,
        col: None,
    })
}

fn split_line_col(s: &str) -> (&str, Option<u32>, Option<u32>) {
    let Some((before_last, last)) = s.rsplit_once(':') else {
        return (s, None, None);
    };
    let Ok(last_num) = last.parse::<u32>() else {
        return (s, None, None);
    };
    if last_num == 0 || before_last.is_empty() {
        return (s, None, None);
    }
    if let Some((before_prev, prev)) = before_last.rsplit_once(':') {
        if let Ok(prev_num) = prev.parse::<u32>() {
            if prev_num > 0 && !before_prev.is_empty() {
                return (before_prev, Some(prev_num), Some(last_num));
            }
        }
    }
    (before_last, Some(last_num), None)
}

fn rel_to_slash(path: &Path) -> String {
    path.components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn strip_workspace_prefix(rel: &str) -> Option<(&str, &str)> {
    let (ws, inner) = rel.strip_prefix(".workspaces/")?.split_once('/')?;
    (!ws.is_empty() && !inner.is_empty()).then_some((ws, inner))
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(comp.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn resolve_live_file(canon_root: &Path, candidate: &Path) -> Option<(String, PathBuf, Option<String>)> {
    let canon = std::fs::canonicalize(candidate).ok()?;
    if !canon.starts_with(canon_root) || !canon.is_file() {
        return None;
    }
    let rel = rel_to_slash(canon.strip_prefix(canon_root).ok()?);
    if rel.is_empty() {
        return None;
    }
    let ws = strip_workspace_prefix(&rel).map(|(w, _)| w.to_string());
    Some((rel, canon, ws))
}

fn relative_under_root(canon_root: &Path, raw_root: &Path, abs_path: &str) -> Option<String> {
    let p = Path::new(abs_path);
    if let Some(resolved) = pt_client::resolve_local_canonical_path(p) {
        return resolved.strip_prefix(canon_root).ok().map(rel_to_slash);
    }
    let norm = normalize_lexical(p);
    norm.strip_prefix(normalize_lexical(canon_root))
        .or_else(|_| norm.strip_prefix(normalize_lexical(raw_root)))
        .ok()
        .map(rel_to_slash)
}

fn matches_query(rel_path: &str, query: &str) -> bool {
    rel_path == query
        || strip_workspace_prefix(rel_path).is_some_and(|(_, inner)| inner == query)
        || (rel_path.len() > query.len()
            && rel_path.ends_with(query)
            && rel_path.as_bytes()[rel_path.len() - query.len() - 1] == b'/')
}

fn matches_originating_turn(entry: &EvidenceEntry, turn_index: Option<u64>, prompt_id: Option<&str>) -> bool {
    if let (Some(pid), Some(entry_pid)) = (prompt_id, entry.prompt_id.as_deref()) {
        return pid == entry_pid;
    }
    turn_index.is_some_and(|ti| entry.turn_index == ti)
}

fn make_target(
    rel_path: String,
    abs_path: PathBuf,
    line: Option<u32>,
    col: Option<u32>,
    source: FileLinkSource,
    workspace: Option<String>,
) -> ResolvedFileTarget {
    ResolvedFileTarget {
        rel_path,
        abs_path: abs_path.to_string_lossy().into_owned(),
        line,
        col,
        source,
        workspace,
    }
}

fn resolved(raw: &str, best: Option<ResolvedFileTarget>, alternatives: Vec<ResolvedFileTarget>) -> ResolvedTranscriptPath {
    ResolvedTranscriptPath {
        candidate: raw.to_string(),
        best,
        alternatives,
        rel_path: None,
        fallback_banner: None,
        deleted_workspace: None,
        retained_diff_preview: None,
    }
}

fn turn_cwd_rel(canon_root: &Path, raw_root: &Path, evidence: &[EvidenceEntry], turn_index: Option<u64>) -> Option<String> {
    evidence
        .iter()
        .rev()
        .filter(|e| e.kind == EvidenceKind::Cwd && turn_index.is_none_or(|ti| e.turn_index <= ti))
        .find_map(|e| relative_under_root(canon_root, raw_root, &e.abs_path))
        .filter(|rel| !rel.is_empty())
}

fn catalog_rank<'a>(
    entry_rel: &'a str,
    entry_ws: Option<&str>,
    query: &str,
    cwd_rel: Option<&str>,
    cwd_ws: Option<&str>,
) -> (u8, usize, &'a str) {
    let depth = entry_rel.matches('/').count();
    let tier = if let Some(cwd) = cwd_rel {
        let in_cwd = entry_rel.starts_with(cwd) && entry_rel.as_bytes().get(cwd.len()) == Some(&b'/');
        if in_cwd && entry_rel.len() == cwd.len() + 1 + query.len() && entry_rel.ends_with(query) {
            0
        } else if in_cwd {
            1
        } else if cwd_ws.is_some() && entry_ws == cwd_ws {
            2
        } else if entry_ws.is_none() {
            3
        } else {
            4
        }
    } else if entry_ws.is_none() {
        3
    } else {
        4
    };
    (tier, depth, entry_rel)
}

fn try_deleted_workspace_fallback(
    raw: &str,
    canon_root: &Path,
    rel_path: &str,
    line: Option<u32>,
    col: Option<u32>,
    retained_diff_preview: Option<DiffPreviewSummary>,
) -> Option<ResolvedTranscriptPath> {
    let (ws, inner) = strip_workspace_prefix(rel_path)?;
    if canon_root.join(".workspaces").join(ws).exists() {
        return None;
    }
    let (best, missing_rel, banner) =
        if let Some((root_rel, root_abs, _)) = resolve_live_file(canon_root, &canon_root.join(inner)) {
            (
                Some(make_target(root_rel, root_abs, line, col, FileLinkSource::WorkspaceFallback, None)),
                None,
                "Opened from repo root; workspace removed",
            )
        } else {
            (None, Some(rel_path.to_string()), "File no longer exists")
        };
    Some(ResolvedTranscriptPath {
        candidate: raw.to_string(),
        best,
        alternatives: Vec::new(),
        rel_path: missing_rel,
        fallback_banner: Some(banner.to_string()),
        deleted_workspace: Some(ws.to_string()),
        retained_diff_preview,
    })
}

/// Options controlling transcript link resolution behavior.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolveTranscriptOptions {
    pub literal: bool,
    /// Allow resolving existing absolute paths outside `project_root` (local host only).
    /// Must be `false` for remote helpers whose `HostFs` read path rejects absolute paths.
    pub allow_external_absolute: bool,
}

impl ResolveTranscriptOptions {
    pub const fn local(literal: bool) -> Self {
        Self {
            literal,
            allow_external_absolute: true,
        }
    }

    pub const fn remote(literal: bool) -> Self {
        Self {
            literal,
            allow_external_absolute: false,
        }
    }
}

struct ResolveCtx<'a> {
    canon_root: &'a Path,
    raw_root: &'a Path,
    evidence: &'a [EvidenceEntry],
    catalog: &'a [FsCatalogEntry],
    turn_index: Option<u64>,
    prompt_id: Option<&'a str>,
    cwd_rel: Option<&'a str>,
    cwd_ws: Option<&'a str>,
    literal: bool,
    allow_external_absolute: bool,
}

/// Resolve a batch of transcript link candidates against a host's project root and session evidence.
pub async fn resolve_transcript_paths(
    host_id: &str,
    project_root: &Path,
    evidence: &[EvidenceEntry],
    turn_index: Option<u64>,
    prompt_id: Option<&str>,
    candidates: &[String],
    literal: bool,
) -> Result<ResolveTranscriptPathsResponse, HostFsError> {
    resolve_transcript_paths_with_options(
        host_id,
        project_root,
        evidence,
        turn_index,
        prompt_id,
        candidates,
        ResolveTranscriptOptions::local(literal),
    )
    .await
}

/// Resolve a batch of transcript link candidates with explicit resolution options.
pub async fn resolve_transcript_paths_with_options(
    host_id: &str,
    project_root: &Path,
    evidence: &[EvidenceEntry],
    turn_index: Option<u64>,
    prompt_id: Option<&str>,
    candidates: &[String],
    options: ResolveTranscriptOptions,
) -> Result<ResolveTranscriptPathsResponse, HostFsError> {
    if host_id != "local" {
        return Err(HostFsError::UnsupportedRemote(host_id.to_string()));
    }
    let canon_root = std::fs::canonicalize(project_root).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            HostFsError::NotFound(project_root.display().to_string())
        } else {
            HostFsError::Io(e)
        }
    })?;
    if !canon_root.is_dir() {
        return Err(HostFsError::NotADirectory(project_root.display().to_string()));
    }
    let catalog_entries = if options.literal {
        Vec::new()
    } else {
        host_fs_for_host(host_id)
            .catalog(&canon_root, None)
            .await?
            .entries
    };
    let cwd_rel = if options.literal {
        None
    } else {
        turn_cwd_rel(&canon_root, project_root, evidence, turn_index)
    };
    let cwd_ws = cwd_rel.as_deref().and_then(|c| {
        c.strip_prefix(".workspaces/")
            .map(|rest| rest.split('/').next().unwrap_or(rest))
            .filter(|s| !s.is_empty())
    });
    let ctx = ResolveCtx {
        canon_root: &canon_root,
        raw_root: project_root,
        evidence,
        catalog: &catalog_entries,
        turn_index,
        prompt_id,
        cwd_rel: cwd_rel.as_deref(),
        cwd_ws,
        literal: options.literal,
        allow_external_absolute: options.allow_external_absolute,
    };
    let matches = candidates.iter().map(|raw| resolve_one(&ctx, raw)).collect();
    Ok(ResolveTranscriptPathsResponse { matches })
}

fn find_retained_diff_preview(ctx: &ResolveCtx<'_>, rel_path: &str) -> Option<DiffPreviewSummary> {
    for originating_only in [true, false] {
        if originating_only && ctx.turn_index.is_none() && ctx.prompt_id.is_none() {
            continue;
        }
        for entry in ctx.evidence.iter().rev() {
            if entry.diff_preview.is_none() {
                continue;
            }
            if originating_only {
                if !matches_originating_turn(entry, ctx.turn_index, ctx.prompt_id) {
                    continue;
                }
            } else if ctx.turn_index.is_some_and(|ti| entry.turn_index > ti) {
                continue;
            }
            let Some(rel) = relative_under_root(ctx.canon_root, ctx.raw_root, &entry.abs_path) else {
                continue;
            };
            if rel == rel_path {
                return entry.diff_preview.clone();
            }
        }
    }
    None
}

fn resolve_one(ctx: &ResolveCtx<'_>, raw: &str) -> ResolvedTranscriptPath {
    let Some(parsed) = (if ctx.literal {
        parse_literal_candidate(raw)
    } else {
        parse_candidate(raw)
    }) else {
        return resolved(raw, None, Vec::new());
    };
    let (line, col) = (parsed.line, parsed.col);

    // Priority 1a: Absolute path (inside project root -> repo-relative; outside project root -> canonical abs path if regular file).
    if parsed.path.starts_with('/') {
        if let Some((rel, canon, ws)) = resolve_live_file(ctx.canon_root, Path::new(&parsed.path)) {
            return resolved(raw, Some(make_target(rel, canon, line, col, FileLinkSource::Explicit, ws)), Vec::new());
        }
        if let Some(rel) = relative_under_root(ctx.canon_root, ctx.raw_root, &parsed.path)
            .filter(|r| !r.is_empty())
        {
            let preview = find_retained_diff_preview(ctx, &rel);
            if !ctx.literal {
                if let Some(fb) = try_deleted_workspace_fallback(raw, ctx.canon_root, &rel, line, col, preview.clone()) {
                    return fb;
                }
            }
            return ResolvedTranscriptPath {
                candidate: raw.to_string(),
                best: None,
                alternatives: Vec::new(),
                rel_path: Some(rel),
                fallback_banner: Some("File no longer exists".to_string()),
                deleted_workspace: None,
                retained_diff_preview: preview,
            };
        }
        if ctx.allow_external_absolute {
            let abs_candidate = Path::new(&parsed.path);
            if !abs_candidate.components().any(|c| matches!(c, Component::ParentDir)) {
                if let Ok(canon) = std::fs::canonicalize(abs_candidate) {
                    let is_credential = canon.components().any(|c| match c {
                        Component::Normal(name) => name
                            .to_string_lossy()
                            .eq_ignore_ascii_case("credential.json"),
                        _ => false,
                    });
                    if canon.is_file() && !is_credential {
                        let abs_str = canon.to_string_lossy().into_owned();
                        return resolved(
                            raw,
                            Some(make_target(abs_str, canon, line, col, FileLinkSource::Explicit, None)),
                            Vec::new(),
                        );
                    }
                }
            }
        }
        return resolved(raw, None, Vec::new());
    }

    if ctx.literal {
        return match resolve_live_file(ctx.canon_root, &ctx.canon_root.join(&parsed.path)) {
            Some((rel, canon, ws)) => {
                resolved(raw, Some(make_target(rel, canon, None, None, FileLinkSource::Explicit, ws)), Vec::new())
            }
            None => resolved(raw, None, Vec::new()),
        };
    }

    // Reject parent-dir traversal escaping project root.
    if Path::new(&parsed.path).components().any(|c| matches!(c, Component::ParentDir)) {
        return match resolve_live_file(ctx.canon_root, &ctx.canon_root.join(&parsed.path)) {
            Some((rel, canon, ws)) => {
                resolved(raw, Some(make_target(rel, canon, line, col, FileLinkSource::Explicit, ws)), Vec::new())
            }
            None => resolved(raw, None, Vec::new()),
        };
    }

    let has_slash = parsed.path.contains('/');
    let query = parsed.path.trim_start_matches("./").trim_end_matches('/');
    if query.is_empty() {
        return resolved(raw, None, Vec::new());
    }

    // Priority 1b: Explicit relative path on disk.
    if has_slash {
        if let Some((rel, canon, ws)) = resolve_live_file(ctx.canon_root, &ctx.canon_root.join(query)) {
            return resolved(raw, Some(make_target(rel, canon, line, col, FileLinkSource::Explicit, ws)), Vec::new());
        }
        let preview = find_retained_diff_preview(ctx, query);
        if let Some(fb) = try_deleted_workspace_fallback(raw, ctx.canon_root, query, line, col, preview) {
            return fb;
        }
    }

    let mut cat_matches: Vec<&FsCatalogEntry> = ctx.catalog.iter().filter(|e| matches_query(&e.rel_path, query)).collect();
    cat_matches.sort_by(|a, b| {
        catalog_rank(&a.rel_path, a.workspace.as_deref(), query, ctx.cwd_rel, ctx.cwd_ws).cmp(
            &catalog_rank(&b.rel_path, b.workspace.as_deref(), query, ctx.cwd_rel, ctx.cwd_ws),
        )
    });
    let build_alts = |best_rel: &str| -> Vec<ResolvedFileTarget> {
        let mut seen = HashSet::from([best_rel.to_string()]);
        cat_matches
            .iter()
            .filter(|e| seen.insert(e.rel_path.clone()))
            .filter_map(|e| resolve_live_file(ctx.canon_root, &ctx.canon_root.join(&e.rel_path)))
            .map(|(rel, canon, ws)| make_target(rel, canon, line, col, FileLinkSource::Catalog, ws))
            .collect()
    };

    let mut missing_diff: Option<(String, Option<DiffPreviewSummary>)> = None;

    // Priority 2 (originating turn write_target) & Priority 3 (earlier session touch evidence).
    for (source, originating_only) in [
        (FileLinkSource::TurnWriteTarget, true),
        (FileLinkSource::SessionEvidence, false),
    ] {
        if originating_only && ctx.turn_index.is_none() && ctx.prompt_id.is_none() {
            continue;
        }
        for entry in ctx.evidence.iter().rev() {
            if originating_only {
                if !matches_originating_turn(entry, ctx.turn_index, ctx.prompt_id)
                    || !matches!(entry.kind, EvidenceKind::Write | EvidenceKind::Edit | EvidenceKind::Delete)
                {
                    continue;
                }
            } else if ctx.turn_index.is_some_and(|ti| entry.turn_index > ti)
                || !matches!(entry.kind, EvidenceKind::Write | EvidenceKind::Edit | EvidenceKind::Read | EvidenceKind::Delete)
            {
                continue;
            }
            let Some(rel) = relative_under_root(ctx.canon_root, ctx.raw_root, &entry.abs_path) else {
                continue;
            };
            if !matches_query(&rel, query) {
                continue;
            }
            if entry.kind == EvidenceKind::Delete {
                if originating_only
                    && resolve_live_file(ctx.canon_root, &ctx.canon_root.join(&rel)).is_none()
                {
                    if let Some(mut fb) = try_deleted_workspace_fallback(
                        raw,
                        ctx.canon_root,
                        &rel,
                        line,
                        col,
                        entry.diff_preview.clone(),
                    ) {
                        if let Some(ref b) = fb.best {
                            fb.alternatives = build_alts(&b.rel_path);
                        }
                        return fb;
                    }
                    return ResolvedTranscriptPath {
                        candidate: raw.to_string(),
                        best: None,
                        alternatives: Vec::new(),
                        rel_path: Some(rel),
                        fallback_banner: Some("File no longer exists".to_string()),
                        deleted_workspace: None,
                        retained_diff_preview: entry.diff_preview.clone(),
                    };
                }
            } else {
                if let Some((live_rel, canon, ws)) = resolve_live_file(ctx.canon_root, &ctx.canon_root.join(&rel)) {
                    let alts = build_alts(&live_rel);
                    return resolved(raw, Some(make_target(live_rel, canon, line, col, source, ws)), alts);
                }
                if let Some(mut fb) = try_deleted_workspace_fallback(raw, ctx.canon_root, &rel, line, col, entry.diff_preview.clone()) {
                    if let Some(ref b) = fb.best {
                        fb.alternatives = build_alts(&b.rel_path);
                    }
                    return fb;
                }
            }
            if missing_diff.is_none() {
                missing_diff = Some((rel, entry.diff_preview.clone()));
            }
        }
    }

    // Priority 4: Repo root + `.workspaces/*` catalog (ties broken by turn cwd, then repo root).
    let mut live_catalog: Vec<ResolvedFileTarget> = cat_matches
        .iter()
        .filter_map(|e| resolve_live_file(ctx.canon_root, &ctx.canon_root.join(&e.rel_path)))
        .map(|(rel, canon, ws)| make_target(rel, canon, line, col, FileLinkSource::Catalog, ws))
        .collect();
    if !live_catalog.is_empty() {
        let best = live_catalog.remove(0);
        return resolved(raw, Some(best), live_catalog);
    }

    // Priority 5: Missing file with retained diff preview (ready for E3).
    if let Some((missing_rel, retained_diff_preview)) = missing_diff {
        return ResolvedTranscriptPath {
            candidate: raw.to_string(),
            best: None,
            alternatives: Vec::new(),
            rel_path: Some(missing_rel),
            fallback_banner: Some("File no longer exists".to_string()),
            deleted_workspace: None,
            retained_diff_preview,
        };
    }

    resolved(raw, None, Vec::new())
}

#[cfg(test)]
mod tests {
    use super::*;
    use pt_bridge::DiffPreviewLineSummary;
    use uuid::Uuid;

    fn temp_repo(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pt-file-links-{label}-{}", Uuid::new_v4()));
        for sub in ["src", "docs", ".workspaces/a", ".workspaces/b"] {
            std::fs::create_dir_all(dir.join(sub)).unwrap();
        }
        std::fs::write(dir.join("notes.md"), "# root notes\n").unwrap();
        std::fs::write(dir.join("docs/notes.md"), "# docs notes\n").unwrap();
        std::fs::write(dir.join(".workspaces/a/notes.md"), "# ws a notes\n").unwrap();
        std::fs::write(dir.join(".workspaces/b/notes.md"), "# ws b notes\n").unwrap();
        std::fs::write(dir.join("src/long_file.ts"), "export const x = 1;\n").unwrap();
        std::fs::write(dir.join("Cargo.toml"), "[package]\nname = \"demo\"\n").unwrap();
        dir
    }

    fn ev(turn_index: u64, prompt_id: &str, kind: EvidenceKind, abs_path: PathBuf) -> EvidenceEntry {
        EvidenceEntry {
            call_id: None,
            prompt_id: Some(prompt_id.to_string()),
            turn_index,
            kind,
            abs_path: abs_path.to_string_lossy().into_owned(),
            diff_preview: None,
            subagent_id: None,
        }
    }

    #[test]
    fn parses_path_line_and_col_variants() {
        assert_eq!(parse_candidate("src/long_file.ts:40"), Some(ParsedCandidate { path: "src/long_file.ts".into(), line: Some(40), col: None }));
        assert_eq!(parse_candidate("notes.md:12:5"), Some(ParsedCandidate { path: "notes.md".into(), line: Some(12), col: Some(5) }));
        assert_eq!(parse_candidate("`Cargo.toml`"), Some(ParsedCandidate { path: "Cargo.toml".into(), line: None, col: None }));
        assert_eq!(parse_candidate("https://example.com/a:10"), None);
        assert_eq!(parse_candidate("bad\0path"), None);
    }

    #[tokio::test]
    async fn resolves_in_exact_priority_order_and_breaks_catalog_ties() {
        let root = temp_repo("priority");
        let canon = std::fs::canonicalize(&root).unwrap();
        let evidence = vec![
            ev(0, "p0", EvidenceKind::Read, canon.join(".workspaces/b/notes.md")),
            ev(1, "p1", EvidenceKind::Cwd, canon.join(".workspaces/a")),
            ev(1, "p1", EvidenceKind::Edit, canon.join(".workspaces/a/notes.md")),
        ];

        // 1. Explicit relative & absolute paths inside root win.
        let abs_ts = format!("{}:40:3", canon.join("src/long_file.ts").display());
        let res = resolve_transcript_paths(
            "local", &root, &evidence, Some(1), Some("p1"),
            &["docs/notes.md".into(), ".workspaces/b/notes.md:7".into(), abs_ts],
            false,
        ).await.unwrap();
        assert_eq!(res.matches[0].best.as_ref().unwrap().rel_path, "docs/notes.md");
        assert_eq!(res.matches[0].best.as_ref().unwrap().source, FileLinkSource::Explicit);
        assert_eq!(res.matches[1].best.as_ref().unwrap().rel_path, ".workspaces/b/notes.md");
        assert_eq!(res.matches[1].best.as_ref().unwrap().line, Some(7));
        assert_eq!(res.matches[1].best.as_ref().unwrap().workspace.as_deref(), Some("b"));
        assert_eq!(res.matches[2].best.as_ref().unwrap().rel_path, "src/long_file.ts");
        assert_eq!((res.matches[2].best.as_ref().unwrap().line, res.matches[2].best.as_ref().unwrap().col), (Some(40), Some(3)));

        // 2. Originating turn write_target beats root notes.md and earlier session evidence.
        let res1 = resolve_transcript_paths("local", &root, &evidence, Some(1), Some("p1"), &["notes.md:12:5".into()], false).await.unwrap();
        let b1 = res1.matches[0].best.as_ref().unwrap();
        assert_eq!((b1.rel_path.as_str(), b1.source, b1.line, b1.col), (".workspaces/a/notes.md", FileLinkSource::TurnWriteTarget, Some(12), Some(5)));
        assert!(res1.matches[0].alternatives.iter().any(|a| a.rel_path == "notes.md"));

        // 3. Earlier session evidence beats catalog when originating turn has no write_target.
        let res0 = resolve_transcript_paths("local", &root, &evidence, Some(0), Some("p0"), &["notes.md".into()], false).await.unwrap();
        assert_eq!(res0.matches[0].best.as_ref().unwrap().rel_path, ".workspaces/b/notes.md");
        assert_eq!(res0.matches[0].best.as_ref().unwrap().source, FileLinkSource::SessionEvidence);

        // 4a. Catalog tie broken by originating turn's tracked cwd.
        let cwd_only = vec![ev(0, "p0", EvidenceKind::Cwd, canon.join(".workspaces/b"))];
        let res_cwd = resolve_transcript_paths("local", &root, &cwd_only, Some(0), Some("p0"), &["notes.md".into()], false).await.unwrap();
        assert_eq!(res_cwd.matches[0].best.as_ref().unwrap().rel_path, ".workspaces/b/notes.md");
        assert_eq!(res_cwd.matches[0].best.as_ref().unwrap().source, FileLinkSource::Catalog);
        assert_eq!(res_cwd.matches[0].alternatives.len(), 3);

        // 4b. Catalog tie with no cwd prefers repo root over workspaces.
        let res_root = resolve_transcript_paths("local", &root, &[], None, None, &["notes.md".into()], false).await.unwrap();
        assert_eq!(res_root.matches[0].best.as_ref().unwrap().rel_path, "notes.md");
        assert_eq!(res_root.matches[0].best.as_ref().unwrap().source, FileLinkSource::Catalog);
        assert_eq!(res_root.matches[0].alternatives.len(), 3);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn rejects_escapes_and_handles_deleted_workspace_and_ssh() {
        let root = temp_repo("escape");
        let outside = std::env::temp_dir().join(format!("pt-file-links-out-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&outside).unwrap();
        let secret = outside.join("secret.txt");
        std::fs::write(&secret, "top-secret").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&secret, root.join("escape_link.txt")).unwrap();

        let res = resolve_transcript_paths(
            "local", &root, &[], None, None,
            &[
                "../secret.txt".into(),
                "escape_link.txt".into(),
                format!("{}/../secret.txt", root.display()),
                secret.to_string_lossy().into_owned(),
            ],
            false,
        ).await.unwrap();
        // Relative `..` traversal, relative symlink escapes, and absolute paths with `..` are rejected.
        assert!(res.matches[0].best.is_none());
        assert!(res.matches[1].best.is_none());
        assert!(res.matches[2].best.is_none());
        // Direct existing local absolute path outside project_root resolves to its canonical absolute path.
        let canon_secret = std::fs::canonicalize(&secret).unwrap();
        let best_ext = res.matches[3].best.as_ref().expect("external absolute file should resolve");
        assert_eq!(best_ext.rel_path, canon_secret.to_string_lossy());
        assert_eq!(best_ext.abs_path, canon_secret.to_string_lossy());
        assert_eq!(best_ext.source, FileLinkSource::Explicit);
        assert!(best_ext.workspace.is_none());

        // Absolute paths to session scratch HTML and missing/directory/credential external paths.
        let scratch_dir = outside.join("sessions-v1/s1/scratch");
        std::fs::create_dir_all(&scratch_dir).unwrap();
        let scratch_html = scratch_dir.join("erde-jahreszeiten.html");
        std::fs::write(&scratch_html, "<html><body>Seasons</body></html>").unwrap();
        let cred_file = outside.join("credential.json");
        std::fs::write(&cred_file, "{}").unwrap();
        let ext_res = resolve_transcript_paths(
            "local",
            &root,
            &[],
            None,
            None,
            &[
                format!("{}:14:2", scratch_html.display()),
                outside.join("does-not-exist.html").to_string_lossy().into_owned(),
                outside.to_string_lossy().into_owned(),
                cred_file.to_string_lossy().into_owned(),
            ],
            false,
        )
        .await
        .unwrap();
        let canon_scratch_html = std::fs::canonicalize(&scratch_html).unwrap();
        let sb = ext_res.matches[0].best.as_ref().expect("scratch html should resolve");
        assert_eq!(sb.rel_path, canon_scratch_html.to_string_lossy());
        assert_eq!((sb.line, sb.col), (Some(14), Some(2)));
        assert!(ext_res.matches[1].best.is_none());
        assert!(ext_res.matches[2].best.is_none());
        assert!(ext_res.matches[3].best.is_none());

        let canon = std::fs::canonicalize(&root).unwrap();
        let mut edit_ev = ev(0, "p0", EvidenceKind::Edit, canon.join(".workspaces/a/notes.md"));
        edit_ev.diff_preview = Some(DiffPreviewSummary {
            summary: "Edited notes.md (+1 -1)".into(),
            old_path: Some("notes.md".into()),
            new_path: "notes.md".into(),
            added_lines: 1,
            removed_lines: 1,
            omitted_line_count: 0,
            lines: vec![DiffPreviewLineSummary::Added { text: "hi".into() }],
        });
        std::fs::remove_dir_all(root.join(".workspaces/a")).unwrap();
        let fb = resolve_transcript_paths(
            "local",
            &root,
            &[edit_ev.clone()],
            Some(0),
            Some("p0"),
            &["notes.md".into(), ".workspaces/a/notes.md".into()],
            false,
        )
        .await
        .unwrap();
        for m in &fb.matches {
            assert_eq!(m.best.as_ref().unwrap().rel_path, "notes.md");
            assert_eq!(m.best.as_ref().unwrap().source, FileLinkSource::WorkspaceFallback);
            assert_eq!(m.deleted_workspace.as_deref(), Some("a"));
            assert_eq!(m.fallback_banner.as_deref(), Some("Opened from repo root; workspace removed"));
            assert!(m.retained_diff_preview.is_some());
        }

        // Deleting root notes.md too yields missing-everywhere + retained DiffPreview.
        std::fs::remove_file(root.join("notes.md")).unwrap();
        let missing = resolve_transcript_paths(
            "local",
            &root,
            &[edit_ev],
            Some(0),
            Some("p0"),
            &["notes.md".into(), ".workspaces/a/notes.md".into()],
            false,
        )
        .await
        .unwrap();
        for m in &missing.matches {
            assert!(m.best.is_none());
            assert_eq!(m.deleted_workspace.as_deref(), Some("a"));
            assert_eq!(m.fallback_banner.as_deref(), Some("File no longer exists"));
            assert!(m.retained_diff_preview.is_some());
        }

        // Originating-turn Delete returns missing + retained DiffPreview even if another workspace has a copy.
        std::fs::create_dir_all(root.join(".workspaces/b/src")).unwrap();
        std::fs::write(root.join(".workspaces/b/src/obsolete.ts"), "export const obsolete = true;\n").unwrap();
        let mut del_ev = ev(1, "p1", EvidenceKind::Delete, canon.join("src/obsolete.ts"));
        del_ev.diff_preview = Some(DiffPreviewSummary {
            summary: "Deleted src/obsolete.ts (+0 -1)".into(),
            old_path: Some("src/obsolete.ts".into()),
            new_path: "src/obsolete.ts".into(),
            added_lines: 0,
            removed_lines: 1,
            omitted_line_count: 0,
            lines: vec![DiffPreviewLineSummary::Removed { text: "export const obsolete = true;".into() }],
        });
        let del_res = resolve_transcript_paths(
            "local",
            &root,
            &[del_ev.clone()],
            Some(1),
            Some("p1"),
            &["src/obsolete.ts".into()],
            false,
        )
        .await
        .unwrap();
        let dm = &del_res.matches[0];
        assert!(dm.best.is_none());
        assert_eq!(dm.rel_path.as_deref(), Some("src/obsolete.ts"));
        assert!(dm.deleted_workspace.is_none());
        assert_eq!(dm.fallback_banner.as_deref(), Some("File no longer exists"));
        assert!(dm.retained_diff_preview.is_some());

        // Originating-turn Delete inside a STILL-PRESENT workspace must NOT set deleted_workspace.
        let mut ws_del_ev = ev(2, "p2", EvidenceKind::Delete, canon.join(".workspaces/b/src/ws_deleted.ts"));
        ws_del_ev.diff_preview = del_ev.diff_preview.clone();
        let ws_del_res = resolve_transcript_paths(
            "local",
            &root,
            &[ws_del_ev],
            Some(2),
            Some("p2"),
            &["src/ws_deleted.ts".into()],
            false,
        )
        .await
        .unwrap();
        let wdm = &ws_del_res.matches[0];
        assert!(wdm.best.is_none());
        assert_eq!(wdm.rel_path.as_deref(), Some(".workspaces/b/src/ws_deleted.ts"));
        assert!(wdm.deleted_workspace.is_none());
        assert_eq!(wdm.fallback_banner.as_deref(), Some("File no longer exists"));
        assert!(wdm.retained_diff_preview.is_some());

        // Originating-turn Delete inside a REMOVED workspace with a live root copy auto-falls back to root.
        let mut removed_ws_del_ev = ev(3, "p3", EvidenceKind::Delete, canon.join(".workspaces/a/src/long_file.ts"));
        removed_ws_del_ev.diff_preview = del_ev.diff_preview.clone();
        let removed_ws_del_res = resolve_transcript_paths(
            "local",
            &root,
            &[removed_ws_del_ev],
            Some(3),
            Some("p3"),
            &["long_file.ts".into()],
            false,
        )
        .await
        .unwrap();
        let rwdm = &removed_ws_del_res.matches[0];
        assert_eq!(rwdm.best.as_ref().unwrap().rel_path, "src/long_file.ts");
        assert_eq!(rwdm.best.as_ref().unwrap().source, FileLinkSource::WorkspaceFallback);
        assert_eq!(rwdm.deleted_workspace.as_deref(), Some("a"));
        assert_eq!(rwdm.fallback_banner.as_deref(), Some("Opened from repo root; workspace removed"));
        assert!(rwdm.retained_diff_preview.is_some());

        // Absolute path to a missing file in a removed workspace without retained_diff_preview returns clean rel_path.
        let abs_missing = canon.join(".workspaces/a/only_in_a.md").to_string_lossy().into_owned();
        let abs_res = resolve_transcript_paths(
            "local",
            &root,
            &[],
            None,
            None,
            &[abs_missing],
            false,
        )
        .await
        .unwrap();
        let am = &abs_res.matches[0];
        assert!(am.best.is_none());
        assert_eq!(am.rel_path.as_deref(), Some(".workspaces/a/only_in_a.md"));
        assert_eq!(am.deleted_workspace.as_deref(), Some("a"));
        assert_eq!(am.fallback_banner.as_deref(), Some("File no longer exists"));
        assert!(am.retained_diff_preview.is_none());

        // Absolute path to a deleted repo-root file returns clean rel_path + missing banner + retained DiffPreview.
        let abs_deleted_root = canon.join("src/obsolete.ts").to_string_lossy().into_owned();
        let abs_del_res = resolve_transcript_paths(
            "local",
            &root,
            &[del_ev],
            Some(1),
            Some("p1"),
            &[abs_deleted_root],
            false,
        )
        .await
        .unwrap();
        let adm = &abs_del_res.matches[0];
        assert!(adm.best.is_none());
        assert_eq!(adm.rel_path.as_deref(), Some("src/obsolete.ts"));
        assert_eq!(adm.fallback_banner.as_deref(), Some("File no longer exists"));
        assert!(adm.deleted_workspace.is_none());
        assert!(adm.retained_diff_preview.is_some());

        let err = resolve_transcript_paths("ssh:mac-mini", Path::new("/srv/repo"), &[], None, None, &["notes.md".into()], false).await.unwrap_err();
        assert!(matches!(err, HostFsError::UnsupportedRemote(ref h) if h == "ssh:mac-mini"));

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[tokio::test]
    async fn literal_mode_preserves_colons_and_quotes_without_line_parsing() {
        let root = temp_repo("literal");
        let outside = std::env::temp_dir().join(format!("pt-file-links-lit-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&outside).unwrap();

        let report_plain = outside.join("report.md");
        let report_colon = outside.join("report.md:12");
        let quoted_name = outside.join("quote'name'");
        std::fs::write(&report_plain, "# Plain Report\n").unwrap();
        std::fs::write(&report_colon, "# Colon Report\n").unwrap();
        std::fs::write(&quoted_name, "# Quoted Name\n").unwrap();

        let canon_plain = std::fs::canonicalize(&report_plain).unwrap();
        let canon_colon = std::fs::canonicalize(&report_colon).unwrap();
        let canon_quoted = std::fs::canonicalize(&quoted_name).unwrap();

        // 1. Both report.md and report.md:12 exist: literal=true resolves report.md:12 literally.
        let both_lit = resolve_transcript_paths(
            "local",
            &root,
            &[],
            None,
            None,
            &[
                report_colon.to_string_lossy().into_owned(),
                quoted_name.to_string_lossy().into_owned(),
            ],
            true,
        )
        .await
        .unwrap();
        let b_colon = both_lit.matches[0].best.as_ref().expect("report.md:12 should resolve");
        assert_eq!(b_colon.rel_path, canon_colon.to_string_lossy());
        assert_eq!((b_colon.line, b_colon.col), (None, None));
        let b_quoted = both_lit.matches[1].best.as_ref().expect("quote'name' should resolve");
        assert_eq!(b_quoted.rel_path, canon_quoted.to_string_lossy());
        assert_eq!((b_quoted.line, b_quoted.col), (None, None));

        // Non-literal mode (default) still parses `:12` as line 12 of report.md.
        let both_transcript = resolve_transcript_paths(
            "local",
            &root,
            &[],
            None,
            None,
            &[report_colon.to_string_lossy().into_owned()],
            false,
        )
        .await
        .unwrap();
        let b_tx = both_transcript.matches[0].best.as_ref().expect("transcript ref should resolve");
        assert_eq!(b_tx.rel_path, canon_plain.to_string_lossy());
        assert_eq!((b_tx.line, b_tx.col), (Some(12), None));

        // 2. Only report.md:12 exists: literal=true resolves report.md:12.
        std::fs::remove_file(&report_plain).unwrap();
        let only_colon = resolve_transcript_paths(
            "local",
            &root,
            &[],
            None,
            None,
            &[report_colon.to_string_lossy().into_owned()],
            true,
        )
        .await
        .unwrap();
        let oc = only_colon.matches[0].best.as_ref().expect("only report.md:12 should resolve");
        assert_eq!(oc.rel_path, canon_colon.to_string_lossy());
        assert_eq!((oc.line, oc.col), (None, None));

        // 3. Only report.md exists: literal=true for report.md:12 returns best=None (never opens report.md:L12).
        std::fs::write(&report_plain, "# Plain Report\n").unwrap();
        std::fs::remove_file(&report_colon).unwrap();
        let only_plain = resolve_transcript_paths(
            "local",
            &root,
            &[],
            None,
            None,
            &[report_colon.to_string_lossy().into_owned()],
            true,
        )
        .await
        .unwrap();
        assert!(
            only_plain.matches[0].best.is_none(),
            "literal lookup for missing report.md:12 must not fall back to report.md line 12"
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[tokio::test]
    async fn literal_absolute_deleted_workspace_does_not_fall_back_to_root() {
        let root = temp_repo("literal-ws-fallback");
        let canon = std::fs::canonicalize(&root).unwrap();
        std::fs::write(root.join("report.md:12"), "# Root Colon Report\n").unwrap();
        std::fs::remove_dir_all(root.join(".workspaces/a")).unwrap();

        let gone_colon = canon
            .join(".workspaces/a/report.md:12")
            .to_string_lossy()
            .into_owned();
        let gone_notes = canon
            .join(".workspaces/a/notes.md")
            .to_string_lossy()
            .into_owned();

        // Literal absolute requests into a removed workspace must never open the repo-root copy.
        let lit_res = resolve_transcript_paths(
            "local",
            &root,
            &[],
            None,
            None,
            &[gone_colon, gone_notes.clone()],
            true,
        )
        .await
        .unwrap();
        let lit_colon = &lit_res.matches[0];
        assert!(lit_colon.best.is_none());
        assert_eq!(lit_colon.rel_path.as_deref(), Some(".workspaces/a/report.md:12"));
        assert_eq!(lit_colon.fallback_banner.as_deref(), Some("File no longer exists"));
        assert!(lit_colon.deleted_workspace.is_none());

        let lit_notes = &lit_res.matches[1];
        assert!(lit_notes.best.is_none());
        assert_eq!(lit_notes.rel_path.as_deref(), Some(".workspaces/a/notes.md"));
        assert_eq!(lit_notes.fallback_banner.as_deref(), Some("File no longer exists"));
        assert!(lit_notes.deleted_workspace.is_none());

        // Non-literal transcript requests preserve deleted-workspace fallback to the repo root.
        let tx_res = resolve_transcript_paths(
            "local",
            &root,
            &[],
            None,
            None,
            &[gone_notes],
            false,
        )
        .await
        .unwrap();
        let tx_notes = &tx_res.matches[0];
        let best = tx_notes
            .best
            .as_ref()
            .expect("non-literal lookup should fall back to repo root");
        assert_eq!(best.rel_path, "notes.md");
        assert_eq!(best.source, FileLinkSource::WorkspaceFallback);
        assert_eq!(tx_notes.deleted_workspace.as_deref(), Some("a"));
        assert_eq!(
            tx_notes.fallback_banner.as_deref(),
            Some("Opened from repo root; workspace removed")
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn remote_mode_disables_out_of_root_absolute_fallback_while_preserving_in_root_targets() {
        let root = temp_repo("remote-abs-guard");
        let outside = std::env::temp_dir().join(format!("pt-file-links-remote-out-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&outside).unwrap();
        let outside_md = outside.join("report.md");
        std::fs::write(&outside_md, "# outside\n").unwrap();

        let canon_root = std::fs::canonicalize(&root).unwrap();
        let in_root_abs = canon_root.join("src/long_file.ts");
        let in_root_with_line = format!("{}:10:2", in_root_abs.display());
        let outside_str = outside_md.to_string_lossy().into_owned();

        // Non-literal remote mode: rejects out-of-root absolute file, keeps in-root relative target.
        let remote_non_lit = resolve_transcript_paths_with_options(
            "local",
            &root,
            &[],
            None,
            None,
            &[outside_str.clone(), in_root_with_line],
            ResolveTranscriptOptions::remote(false),
        )
        .await
        .unwrap();
        assert!(
            remote_non_lit.matches[0].best.is_none(),
            "remote non-literal mode must not resolve out-of-root absolute paths"
        );
        let in_root_best = remote_non_lit.matches[1]
            .best
            .as_ref()
            .expect("in-root absolute path must resolve remotely");
        assert_eq!(in_root_best.rel_path, "src/long_file.ts");
        assert_eq!((in_root_best.line, in_root_best.col), (Some(10), Some(2)));

        // Literal remote mode: rejects out-of-root absolute file, keeps in-root relative target.
        let remote_lit = resolve_transcript_paths_with_options(
            "local",
            &root,
            &[],
            None,
            None,
            &[outside_str.clone(), in_root_abs.to_string_lossy().into_owned()],
            ResolveTranscriptOptions::remote(true),
        )
        .await
        .unwrap();
        assert!(
            remote_lit.matches[0].best.is_none(),
            "remote literal mode must not resolve out-of-root absolute paths"
        );
        let in_root_lit_best = remote_lit.matches[1]
            .best
            .as_ref()
            .expect("in-root literal absolute path must resolve remotely");
        assert_eq!(in_root_lit_best.rel_path, "src/long_file.ts");
        assert_eq!((in_root_lit_best.line, in_root_lit_best.col), (None, None));

        // Local mode still resolves external absolute paths unchanged.
        let local_res = resolve_transcript_paths(
            "local",
            &root,
            &[],
            None,
            None,
            &[outside_str],
            false,
        )
        .await
        .unwrap();
        assert!(
            local_res.matches[0].best.is_some(),
            "local mode must still resolve external absolute files"
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }
}

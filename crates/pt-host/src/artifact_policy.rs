//! Shared artifact and HTML subasset containment policy.
//!
//! Used by both local sandbox serving in `pt-core` and remote SSH helpers so
//! both enforce identical path containment, `credential.json` denial, and
//! cross-session isolation rules.

use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const MAX_ARTIFACT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArtifactPolicy {
    pub path: PathBuf,
    pub main_roots: Vec<PathBuf>,
    pub subasset_roots: Vec<PathBuf>,
    pub deny_prefixes: Vec<PathBuf>,
    pub scratch_root: Option<PathBuf>,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ArtifactPolicyError {
    #[error("{0}")]
    InvalidPath(String),
    #[error("{0}")]
    AccessDenied(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    ReadFailed(String),
}

impl ArtifactPolicyError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidPath(_) => "invalid_artifact_path",
            Self::AccessDenied(_) => "artifact_access_denied",
            Self::NotFound(_) => "artifact_not_found",
            Self::ReadFailed(_) => "artifact_read_failed",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubassetError {
    Denied,
    Missing,
}

pub struct ArtifactResolutionRequest<'a> {
    pub project_path: &'a str,
    pub declared_cwds: &'a [PathBuf],
    pub session_dir: Option<&'a Path>,
    pub session_id: &'a str,
    pub data_dir: &'a Path,
    pub deny_dirs: &'a [&'a Path],
    pub raw_path: &'a str,
}

#[derive(Debug, Clone)]
pub struct ResolvedArtifactMeta {
    pub policy: ArtifactPolicy,
    pub project_rel_path: Option<String>,
    pub is_scratch: bool,
}

#[derive(Debug, Clone)]
pub struct ResolvedArtifact {
    pub policy: ArtifactPolicy,
    pub project_rel_path: Option<String>,
    pub is_scratch: bool,
    pub bytes: Vec<u8>,
}

pub fn has_credential_component(path: &Path) -> bool {
    path.components().any(|component| match component {
        Component::Normal(name) => name
            .to_string_lossy()
            .eq_ignore_ascii_case("credential.json"),
        _ => false,
    })
}

pub fn is_html_artifact_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| matches!(ext.to_ascii_lowercase().as_str(), "html" | "htm" | "xhtml"))
}

/// Only the literal scratch directory of this session may bypass the
/// `sessions-v1` deny rule. Never promote a symlink target to a trusted root.
pub fn session_scratch_root(
    session_dir: Option<&Path>,
    session_id: &str,
    data_dir: &Path,
) -> Option<PathBuf> {
    let sessions_v1 = data_dir.join("sessions-v1");
    session_dir.and_then(|dir| {
        let expected = sessions_v1
            .canonicalize()
            .ok()?
            .join(session_id)
            .join("scratch");
        let actual = dir.join("scratch").canonicalize().ok()?;
        (actual == expected && actual.is_dir()).then_some(actual)
    })
}

pub fn normalize_artifact_path(raw: &str) -> Result<String, ArtifactPolicyError> {
    let raw = raw.trim();
    let trimmed = if let Some(uri) = raw
        .get(..7)
        .filter(|prefix| prefix.eq_ignore_ascii_case("file://"))
        .map(|_| &raw[7..])
    {
        let path = if let Some(after_localhost) = uri
            .get(..10)
            .filter(|prefix| prefix.eq_ignore_ascii_case("localhost/"))
            .map(|_| &uri[10..])
        {
            after_localhost
        } else if let Some(after_slash) = uri.strip_prefix('/') {
            after_slash
        } else {
            return Err(ArtifactPolicyError::InvalidPath(
                "expected a local file URI".to_string(),
            ));
        };
        let path = path.split(['?', '#']).next().unwrap_or_default();
        format!("/{}", percent_decode_path(path))
    } else {
        raw.to_string()
    };
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(ArtifactPolicyError::InvalidPath(
            "artifact path is empty or invalid".to_string(),
        ));
    }
    Ok(trimmed)
}

#[allow(clippy::result_unit_err)]
pub fn check_allowed(
    candidate: &Path,
    roots: &[PathBuf],
    deny_prefixes: &[PathBuf],
    scratch_root: Option<&Path>,
) -> Result<(), ()> {
    if has_credential_component(candidate) {
        return Err(());
    }
    if !roots.iter().any(|root| candidate.starts_with(root)) {
        return Err(());
    }
    let in_scratch = scratch_root.is_some_and(|scratch| candidate.starts_with(scratch));
    if !in_scratch
        && deny_prefixes
            .iter()
            .any(|prefix| candidate.starts_with(prefix))
    {
        return Err(());
    }
    Ok(())
}

pub fn resolve_subasset(policy: &ArtifactPolicy, subpath: &str) -> Result<PathBuf, SubassetError> {
    if subpath.is_empty() || subpath.contains('\0') || subpath.contains('\\') {
        return Err(SubassetError::Denied);
    }
    let relative = Path::new(subpath);
    for component in relative.components() {
        match component {
            Component::Normal(name) => {
                if name
                    .to_string_lossy()
                    .eq_ignore_ascii_case("credential.json")
                {
                    return Err(SubassetError::Denied);
                }
            }
            Component::CurDir => {}
            _ => return Err(SubassetError::Denied),
        }
    }
    let Some(root) = policy.subasset_roots.first() else {
        return Err(SubassetError::Missing);
    };
    let candidate = root.join(relative);
    let canonical = std::fs::canonicalize(&candidate).map_err(|_| SubassetError::Missing)?;
    if !canonical.is_file() {
        return Err(SubassetError::Missing);
    }
    check_allowed(
        &canonical,
        &policy.subasset_roots,
        &policy.deny_prefixes,
        policy.scratch_root.as_deref(),
    )
    .map_err(|_| SubassetError::Denied)?;
    Ok(canonical)
}

pub fn resolve_artifact_policy(
    req: &ArtifactResolutionRequest<'_>,
) -> Result<ResolvedArtifactMeta, ArtifactPolicyError> {
    let trimmed = normalize_artifact_path(req.raw_path)?;
    let raw_path = Path::new(&trimmed);
    for component in raw_path.components() {
        if matches!(component, Component::ParentDir) {
            return Err(ArtifactPolicyError::AccessDenied(
                "path traversal is not allowed".to_string(),
            ));
        }
    }
    let sessions_v1 = req.data_dir.join("sessions-v1");
    let scratch_root = session_scratch_root(req.session_dir, req.session_id, req.data_dir);
    let canonical_project_root = (!req.project_path.trim().is_empty())
        .then(|| PathBuf::from(req.project_path))
        .and_then(|root| std::fs::canonicalize(root).ok());
    let mut root_paths = Vec::new();
    if !req.project_path.trim().is_empty() {
        root_paths.push(PathBuf::from(req.project_path));
    }
    for cwd in req.declared_cwds {
        if !root_paths.contains(cwd) {
            root_paths.push(cwd.clone());
        }
    }
    let mut main_roots = Vec::new();
    for root_path in &root_paths {
        let Ok(canonical) = std::fs::canonicalize(root_path) else {
            continue;
        };
        if !main_roots.contains(&canonical) {
            main_roots.push(canonical);
        }
    }
    if let Some(scratch) = &scratch_root {
        main_roots.push(scratch.clone());
        root_paths.insert(0, scratch.clone());
    }
    let mut deny_prefixes: Vec<PathBuf> = req
        .deny_dirs
        .iter()
        .map(|dir| std::fs::canonicalize(dir).unwrap_or_else(|_| absolute_path(dir)))
        .collect();
    deny_prefixes.push(
        std::fs::canonicalize(&sessions_v1).unwrap_or_else(|_| absolute_path(&sessions_v1)),
    );
    let candidates: Vec<PathBuf> = if raw_path.is_absolute() {
        vec![raw_path.to_path_buf()]
    } else {
        let mut paths = Vec::new();
        if let (Some(scratch), Ok(relative)) = (&scratch_root, raw_path.strip_prefix("scratch")) {
            if !relative.as_os_str().is_empty() {
                paths.push(scratch.join(relative));
            }
        }
        paths.extend(root_paths.iter().map(|root| root.join(raw_path)));
        paths
    };
    let mut last_error: Option<String> = None;
    for candidate in candidates {
        let canonical = match std::fs::canonicalize(&candidate) {
            Ok(path) => path,
            Err(error) => {
                last_error = Some(error.to_string());
                continue;
            }
        };
        if !canonical.is_file() {
            last_error = Some("artifact is not a regular file".to_string());
            continue;
        }
        if check_allowed(
            &canonical,
            &main_roots,
            &deny_prefixes,
            scratch_root.as_deref(),
        )
        .is_err()
        {
            if raw_path.is_absolute() && is_html_artifact_path(&canonical) {
                let mut external_roots = main_roots.clone();
                external_roots.push(canonical.clone());
                if check_allowed(
                    &canonical,
                    &external_roots,
                    &deny_prefixes,
                    scratch_root.as_deref(),
                )
                .is_ok()
                {
                    main_roots = external_roots;
                } else {
                    return Err(ArtifactPolicyError::AccessDenied(
                        "artifact path is outside allowed roots".to_string(),
                    ));
                }
            } else {
                return Err(ArtifactPolicyError::AccessDenied(
                    "artifact path is outside allowed roots".to_string(),
                ));
            }
        }
        let is_scratch = scratch_root
            .as_ref()
            .is_some_and(|root| canonical.starts_with(root));
        let project_rel_path = if is_scratch {
            None
        } else {
            canonical_project_root
                .as_ref()
                .and_then(|root| canonical.strip_prefix(root).ok())
                .map(|rel| {
                    rel.components()
                        .map(|c| c.as_os_str().to_string_lossy().into_owned())
                        .collect::<Vec<_>>()
                        .join("/")
                })
                .filter(|rel| !rel.is_empty())
        };
        let subasset_root = canonical
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| canonical.clone());
        return Ok(ResolvedArtifactMeta {
            policy: ArtifactPolicy {
                path: canonical,
                main_roots,
                subasset_roots: vec![subasset_root],
                deny_prefixes,
                scratch_root,
            },
            project_rel_path,
            is_scratch,
        });
    }
    Err(ArtifactPolicyError::NotFound(
        last_error.unwrap_or_else(|| "artifact file not found".to_string()),
    ))
}

pub fn resolve_artifact(
    req: &ArtifactResolutionRequest<'_>,
) -> Result<ResolvedArtifact, ArtifactPolicyError> {
    let meta = resolve_artifact_policy(req)?;
    let bytes = pt_fleet::host_fs::read_bounded(&meta.policy.path, MAX_ARTIFACT_BYTES)
        .map_err(|error| ArtifactPolicyError::ReadFailed(error.to_string()))?;
    Ok(ResolvedArtifact {
        policy: meta.policy,
        project_rel_path: meta.project_rel_path,
        is_scratch: meta.is_scratch,
        bytes,
    })
}

fn absolute_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    }
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_path(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' if index + 2 < bytes.len() => {
                if let (Some(high), Some(low)) =
                    (hex_value(bytes[index + 1]), hex_value(bytes[index + 2]))
                {
                    out.push((high << 4) | low);
                    index += 3;
                } else {
                    out.push(bytes[index]);
                    index += 1;
                }
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "pt-artifact-policy-{label}-{}",
                Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn enforces_containment_credential_and_cross_session_denial() {
        let tmp = TempDir::new("containment");
        let project = tmp.path().join("project");
        let data_dir = tmp.path().join("data");
        let state_dir = tmp.path().join("state");
        let session_dir = data_dir.join("sessions-v1/s1");
        let scratch_dir = session_dir.join("scratch");
        let other_session = data_dir.join("sessions-v1/s2/scratch");
        let outside = tmp.path().join("outside");
        for d in [&project, &scratch_dir, &other_session, &state_dir, &outside] {
            std::fs::create_dir_all(d).unwrap();
        }

        std::fs::write(project.join("report.html"), "<h1>ok</h1>").unwrap();
        std::fs::write(project.join("style.css"), "body{}").unwrap();
        std::fs::write(project.join("credential.json"), "{}").unwrap();
        std::fs::write(scratch_dir.join("chart.html"), "<h1>scratch</h1>").unwrap();
        std::fs::write(other_session.join("secret.html"), "<h1>other</h1>").unwrap();
        std::fs::write(state_dir.join("internal.html"), "<h1>state</h1>").unwrap();
        std::fs::write(outside.join("ext.html"), "<h1>ext</h1>").unwrap();
        std::fs::write(outside.join("ext.txt"), "secret").unwrap();

        let deny_dirs: [&Path; 1] = [state_dir.as_path()];
        let run = |raw_path: &str| {
            resolve_artifact(&ArtifactResolutionRequest {
                project_path: project.to_str().unwrap(),
                declared_cwds: &[],
                session_dir: Some(&session_dir),
                session_id: "s1",
                data_dir: &data_dir,
                deny_dirs: &deny_dirs,
                raw_path,
            })
        };

        // Project artifact + subasset allowed.
        let ok = run("report.html").unwrap();
        assert!(!ok.is_scratch);
        assert_eq!(ok.project_rel_path.as_deref(), Some("report.html"));
        assert!(resolve_subasset(&ok.policy, "style.css").is_ok());
        assert_eq!(
            resolve_subasset(&ok.policy, "credential.json"),
            Err(SubassetError::Denied)
        );
        assert_eq!(
            resolve_subasset(&ok.policy, "../outside/ext.txt"),
            Err(SubassetError::Denied)
        );

        // Own session scratch bypasses sessions-v1 deny prefix.
        let scratch = run("scratch/chart.html").unwrap();
        assert!(scratch.is_scratch);
        assert!(scratch.project_rel_path.is_none());

        // Credential file, parent traversal, cross-session scratch, and state_dir denied.
        assert!(matches!(
            run("credential.json"),
            Err(ArtifactPolicyError::AccessDenied(_))
        ));
        assert!(matches!(
            run("../outside/ext.html"),
            Err(ArtifactPolicyError::AccessDenied(_))
        ));
        assert!(matches!(
            run(other_session.join("secret.html").to_str().unwrap()),
            Err(ArtifactPolicyError::AccessDenied(_))
        ));
        assert!(matches!(
            run(state_dir.join("internal.html").to_str().unwrap()),
            Err(ArtifactPolicyError::AccessDenied(_))
        ));

        // External absolute HTML allowed, external non-HTML denied.
        assert!(run(outside.join("ext.html").to_str().unwrap()).is_ok());
        assert!(matches!(
            run(outside.join("ext.txt").to_str().unwrap()),
            Err(ArtifactPolicyError::AccessDenied(_))
        ));
    }

    #[test]
    fn normalize_artifact_path_handles_file_uris_with_plus() {
        let decoded = normalize_artifact_path("file://localhost/tmp/a+b%20c.html?foo=1#bar")
            .expect("decode file URI");
        assert_eq!(decoded, "/tmp/a+b c.html");
    }
}

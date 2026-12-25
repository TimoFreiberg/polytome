//! Dedicated OS watcher for Polytoken `config.yaml`.
//!
//! Watches a resolved Polytoken config root (independent of project tabs),
//! follows symlink target replacements, rearms on directory creation/rename/recreation
//! (including same-path inode replacements), coalesces save bursts, and advances a
//! monotonically increasing config generation.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use pt_bridge::ConfigWatcherStatus;
use sha2::{Digest, Sha256};

pub const DEFAULT_CONFIG_WATCH_DEBOUNCE: Duration = Duration::from_millis(300);

enum WatcherMsg {
    Event(Event),
    Error(String),
    Stop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DirIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
}

fn dir_identity(path: &Path) -> Option<DirIdentity> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_dir() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(DirIdentity {
            dev: meta.dev(),
            ino: meta.ino(),
        })
    }
    #[cfg(not(unix))]
    {
        Some(DirIdentity {})
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ConfigSnapshot {
    exists: bool,
    symlink_target: Option<PathBuf>,
    canonical_target: Option<PathBuf>,
    content: Option<Vec<u8>>,
}

impl ConfigSnapshot {
    fn capture(config_file: &Path) -> Self {
        let symlink_target = std::fs::read_link(config_file).ok();
        let canonical_target = std::fs::canonicalize(config_file).ok();
        let content = std::fs::read(config_file).ok();
        let exists = content.is_some()
            || std::fs::symlink_metadata(config_file).is_ok()
            || canonical_target.is_some();
        Self {
            exists,
            symlink_target,
            canonical_target,
            content,
        }
    }

    fn fingerprint(&self, config_file: &Path) -> String {
        let mut hasher = Sha256::new();
        hasher.update(b"polytome-config-fingerprint-v1\0");

        let name = config_file
            .file_name()
            .map(|n| n.to_string_lossy())
            .unwrap_or_default();
        hasher.update((name.len() as u64).to_be_bytes());
        hasher.update(name.as_bytes());
        hasher.update([u8::from(self.exists)]);

        match &self.symlink_target {
            Some(target) => {
                let s = target.to_string_lossy();
                hasher.update([1u8]);
                hasher.update((s.len() as u64).to_be_bytes());
                hasher.update(s.as_bytes());
            }
            None => hasher.update([0u8]),
        }

        match &self.canonical_target {
            Some(target) => {
                let s = target.to_string_lossy();
                hasher.update([1u8]);
                hasher.update((s.len() as u64).to_be_bytes());
                hasher.update(s.as_bytes());
            }
            None => hasher.update([0u8]),
        }

        match &self.content {
            Some(bytes) => {
                hasher.update([1u8]);
                hasher.update((bytes.len() as u64).to_be_bytes());
                hasher.update(bytes);
            }
            None => hasher.update([0u8]),
        }

        let digest = hasher.finalize();
        let mut hex = String::with_capacity(digest.len() * 2);
        for b in digest {
            let _ = write!(&mut hex, "{b:02x}");
        }
        hex
    }
}

/// Compute a deterministic SHA-256 fingerprint for a Polytoken `config.yaml` file.
///
/// Captures file existence, symlink target, canonical target, and raw bytes so
/// edits, creations, deletions, and symlink retargets made while disconnected are
/// reliably detected across helper restarts.
pub fn compute_config_fingerprint(config_file: &Path) -> String {
    ConfigSnapshot::capture(config_file).fingerprint(config_file)
}

#[derive(Debug, Clone)]
struct WatchPlan {
    config_dir: PathBuf,
    canon_config_dir: Option<PathBuf>,
    config_file: PathBuf,
    canon_config_file: Option<PathBuf>,
    symlink_target_file: Option<PathBuf>,
    canon_symlink_target_file: Option<PathBuf>,
    /// Intermediate missing path segments between nearest existing ancestor and `config_dir`
    /// OR the symlink target's parent directory (inclusive).
    watched_ancestors_to_create: Vec<PathBuf>,
    /// Concrete existing directories to register with `notify::RecommendedWatcher`.
    os_dirs: HashSet<PathBuf>,
}

/// Adds `dir` (if it exists, along with its parent for rename/recreation detection) OR walks up
/// to the nearest existing ancestor while recording missing intermediate components.
fn add_dir_and_ancestors_to_plan(
    dir: &Path,
    os_dirs: &mut HashSet<PathBuf>,
    missing_ancestors: &mut Vec<PathBuf>,
) -> Option<PathBuf> {
    if dir.is_dir() {
        let canon = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
        os_dirs.insert(canon.clone());
        if let Some(parent) = dir.parent().filter(|p| p.is_dir()) {
            os_dirs.insert(std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf()));
        }
        Some(canon)
    } else {
        let mut cursor = Some(dir);
        while let Some(p) = cursor {
            if p.as_os_str().is_empty() {
                break;
            }
            if p.is_dir() {
                let canon = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
                os_dirs.insert(canon);
                break;
            }
            missing_ancestors.push(p.to_path_buf());
            cursor = p.parent();
        }
        None
    }
}

fn resolve_symlink_target_path(config_dir: &Path, config_file: &Path) -> Option<PathBuf> {
    let raw_target = std::fs::read_link(config_file).ok()?;
    let resolved = if raw_target.is_absolute() {
        raw_target
    } else {
        config_dir.join(raw_target)
    };
    Some(resolved)
}

fn compute_watch_plan(config_dir: &Path, config_file: &Path) -> WatchPlan {
    let mut os_dirs = HashSet::new();
    let mut watched_ancestors_to_create = Vec::new();

    let canon_config_dir = add_dir_and_ancestors_to_plan(
        config_dir,
        &mut os_dirs,
        &mut watched_ancestors_to_create,
    );

    let canon_config_file = std::fs::canonicalize(config_file).ok();
    let symlink_target_file = resolve_symlink_target_path(config_dir, config_file);
    let canon_symlink_target_file = symlink_target_file
        .as_ref()
        .and_then(|target| std::fs::canonicalize(target).ok())
        .or_else(|| {
            canon_config_file.as_ref().and_then(|cf| {
                let same_dir = canon_config_dir
                    .as_ref()
                    .is_some_and(|cd| cf.parent() == Some(cd.as_path()));
                (!same_dir).then(|| cf.clone())
            })
        });

    if let Some(target) = canon_symlink_target_file
        .as_ref()
        .or(symlink_target_file.as_ref())
    {
        if let Some(parent) = target.parent() {
            add_dir_and_ancestors_to_plan(parent, &mut os_dirs, &mut watched_ancestors_to_create);
        }
    }

    WatchPlan {
        config_dir: config_dir.to_path_buf(),
        canon_config_dir,
        config_file: config_file.to_path_buf(),
        canon_config_file,
        symlink_target_file,
        canon_symlink_target_file,
        watched_ancestors_to_create,
        os_dirs,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EventRelevance {
    Ignore,
    DirOrAncestorChange,
    DirectConfigChange,
}

fn path_matches_file(event_path: &Path, expected: &Path) -> bool {
    if event_path == expected {
        return true;
    }
    if event_path.file_name() != expected.file_name() {
        return false;
    }
    let (Some(ep), Some(xp)) = (event_path.parent(), expected.parent()) else {
        return false;
    };
    if ep == xp {
        return true;
    }
    match (std::fs::canonicalize(ep), std::fs::canonicalize(xp)) {
        (Ok(cep), Ok(cxp)) => cep == cxp,
        _ => false,
    }
}

fn path_matches_dir(event_path: &Path, expected_dir: &Path) -> bool {
    if event_path == expected_dir {
        return true;
    }
    match (std::fs::canonicalize(event_path), std::fs::canonicalize(expected_dir)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

fn classify_event(event: &Event, plan: &WatchPlan) -> EventRelevance {
    if matches!(event.kind, EventKind::Access(_)) {
        return EventRelevance::Ignore;
    }
    if event.paths.is_empty() {
        return EventRelevance::DirOrAncestorChange;
    }

    let mut relevance = EventRelevance::Ignore;
    for path in &event.paths {
        // 1. Direct match on `config.yaml` (raw or canonical).
        if path_matches_file(path, &plan.config_file) {
            return EventRelevance::DirectConfigChange;
        }
        if let Some(canon_dir) = &plan.canon_config_dir {
            if path_matches_file(path, &canon_dir.join("config.yaml")) {
                return EventRelevance::DirectConfigChange;
            }
        }
        if let Some(canon_file) = &plan.canon_config_file {
            if path_matches_file(path, canon_file) {
                return EventRelevance::DirectConfigChange;
            }
        }
        // 2. Direct match on symlink target file (raw or canonical).
        if let Some(target) = &plan.symlink_target_file {
            if path_matches_file(path, target) {
                return EventRelevance::DirectConfigChange;
            }
        }
        if let Some(canon_target) = &plan.canon_symlink_target_file {
            if path_matches_file(path, canon_target) {
                return EventRelevance::DirectConfigChange;
            }
        }

        // 3. Match on `config_dir` itself or missing ancestor directories (creation/rename/recreation).
        if path_matches_dir(path, &plan.config_dir)
            || plan
                .canon_config_dir
                .as_ref()
                .is_some_and(|cd| path_matches_dir(path, cd))
            || plan
                .watched_ancestors_to_create
                .iter()
                .any(|anc| path_matches_file(path, anc))
        {
            relevance = EventRelevance::DirOrAncestorChange;
            continue;
        }

        // 4. Directory-level coalesced event on symlink target's parent directory.
        if let Some(target_parent) = plan
            .canon_symlink_target_file
            .as_ref()
            .or(plan.symlink_target_file.as_ref())
            .and_then(|t| t.parent())
        {
            if path_matches_dir(path, target_parent) {
                relevance = EventRelevance::DirOrAncestorChange;
            }
        }
    }

    relevance
}

fn sync_watched_dirs(
    watcher: &mut RecommendedWatcher,
    current_dirs: &mut HashMap<PathBuf, Option<DirIdentity>>,
    desired_dirs: &HashSet<PathBuf>,
) -> Result<(), String> {
    let to_remove: Vec<PathBuf> = current_dirs
        .keys()
        .filter(|dir| !desired_dirs.contains(*dir))
        .cloned()
        .collect();
    for old_dir in to_remove {
        match watcher.unwatch(&old_dir) {
            Ok(()) => {}
            Err(err) if matches!(err.kind, notify::ErrorKind::WatchNotFound) => {}
            Err(_) => {}
        }
        current_dirs.remove(&old_dir);
    }

    for desired in desired_dirs {
        let new_id = dir_identity(desired);
        match current_dirs.get(desired) {
            Some(existing_id) if *existing_id == new_id && new_id.is_some() => {
                // Same directory inode is already watched.
            }
            Some(_) => {
                // Directory at the same path was replaced (different inode/dev): unwatch stale
                // descriptor and re-watch the new directory!
                let _ = watcher.unwatch(desired);
                watcher
                    .watch(desired, RecursiveMode::NonRecursive)
                    .map_err(|err| format!("failed to re-watch {}: {err}", desired.display()))?;
                current_dirs.insert(desired.clone(), new_id);
            }
            None => {
                watcher
                    .watch(desired, RecursiveMode::NonRecursive)
                    .map_err(|err| format!("failed to watch {}: {err}", desired.display()))?;
                current_dirs.insert(desired.clone(), new_id);
            }
        }
    }

    if current_dirs.is_empty() {
        return Err("no existing directory available to watch for config changes".to_string());
    }
    Ok(())
}

/// Handle owning the dedicated config watcher thread. Drops cleanly on owner drop.
pub struct ConfigWatcherHandle {
    tx: Sender<WatcherMsg>,
    worker: Option<JoinHandle<()>>,
}

impl ConfigWatcherHandle {
    /// Start watching `config_dir` / `config_file` with `debounce`.
    /// Calls `on_generation(gen)` for each settled change and `on_status(status)` on status changes.
    pub fn start<G, S>(
        config_dir: PathBuf,
        config_file: PathBuf,
        debounce: Duration,
        on_generation: G,
        on_status: S,
    ) -> Result<Self, String>
    where
        G: Fn(u64) + Send + 'static,
        S: Fn(ConfigWatcherStatus) + Send + 'static,
    {
        Self::start_with_fingerprint(
            config_dir,
            config_file,
            debounce,
            move |gen, _fingerprint| on_generation(gen),
            on_status,
        )
        .map(|(handle, _fingerprint)| handle)
    }

    /// Start watching `config_dir` / `config_file` with `debounce`.
    ///
    /// Arms the OS watcher first (buffering events through startup), then captures the
    /// initial baseline snapshot and returns `(handle, initial_fingerprint)` derived from
    /// that exact post-arm snapshot so saves occurring during startup can never be lost.
    /// Calls `on_change(gen, fingerprint)` for each settled change and `on_status(status)`
    /// on status changes.
    pub fn start_with_fingerprint<G, S>(
        config_dir: PathBuf,
        config_file: PathBuf,
        debounce: Duration,
        on_change: G,
        on_status: S,
    ) -> Result<(Self, String), String>
    where
        G: Fn(u64, String) + Send + 'static,
        S: Fn(ConfigWatcherStatus) + Send + 'static,
    {
        Self::start_with_fingerprint_impl(
            config_dir,
            config_file,
            debounce,
            on_change,
            on_status,
            || {},
            || {},
        )
    }

    fn start_with_fingerprint_impl<G, S, A, B>(
        config_dir: PathBuf,
        config_file: PathBuf,
        debounce: Duration,
        on_change: G,
        on_status: S,
        after_arm_before_snapshot: A,
        after_snapshot_before_spawn: B,
    ) -> Result<(Self, String), String>
    where
        G: Fn(u64, String) + Send + 'static,
        S: Fn(ConfigWatcherStatus) + Send + 'static,
        A: FnOnce(),
        B: FnOnce(),
    {
        let config_path_str = config_file.to_string_lossy().into_owned();
        let mut initial_plan = compute_watch_plan(&config_dir, &config_file);
        if initial_plan.os_dirs.is_empty() {
            return Err(format!(
                "no existing ancestor directory found for {}",
                config_dir.display()
            ));
        }

        let (tx, rx) = mpsc::channel::<WatcherMsg>();
        let cb_tx = tx.clone();
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            let msg = match res {
                Ok(ev) => WatcherMsg::Event(ev),
                Err(err) => WatcherMsg::Error(err.to_string()),
            };
            let _ = cb_tx.send(msg);
        })
        .map_err(|err| format!("failed to initialize config watcher: {err}"))?;

        let mut active_dirs = HashMap::new();
        sync_watched_dirs(&mut watcher, &mut active_dirs, &initial_plan.os_dirs)?;
        // Re-check the watch plan once after arming so any directory/symlink created while
        // the initial watches were being installed is also armed before capturing baseline.
        let refreshed_plan = compute_watch_plan(&config_dir, &config_file);
        if refreshed_plan.os_dirs != initial_plan.os_dirs {
            sync_watched_dirs(&mut watcher, &mut active_dirs, &refreshed_plan.os_dirs)?;
            initial_plan = refreshed_plan;
        }

        after_arm_before_snapshot();

        // Capture the baseline snapshot AFTER OS watches are armed so any earlier edit is
        // reflected in `initial_fingerprint` and any subsequent edit is buffered in `rx`.
        let initial_snapshot = ConfigSnapshot::capture(&config_file);
        let initial_fingerprint = initial_snapshot.fingerprint(&config_file);

        after_snapshot_before_spawn();

        let worker = std::thread::Builder::new()
            .name("pt-config-watch".to_string())
            .spawn(move || {
                run_config_watch_loop(
                    watcher,
                    rx,
                    config_dir,
                    config_file,
                    config_path_str,
                    initial_plan,
                    active_dirs,
                    initial_snapshot,
                    debounce,
                    on_change,
                    on_status,
                );
            })
            .map_err(|err| format!("failed to spawn config watcher thread: {err}"))?;

        Ok((
            Self {
                tx,
                worker: Some(worker),
            },
            initial_fingerprint,
        ))
    }
}

impl Drop for ConfigWatcherHandle {
    fn drop(&mut self) {
        let _ = self.tx.send(WatcherMsg::Stop);
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn rearm_watches<S>(
    watcher: &mut RecommendedWatcher,
    active_dirs: &mut HashMap<PathBuf, Option<DirIdentity>>,
    plan: &mut WatchPlan,
    config_dir: &Path,
    config_file: &Path,
    config_path_str: &str,
    last_active: &mut bool,
    on_status: &S,
) where
    S: Fn(ConfigWatcherStatus),
{
    let new_plan = compute_watch_plan(config_dir, config_file);
    match sync_watched_dirs(watcher, active_dirs, &new_plan.os_dirs) {
        Ok(()) => {
            *plan = new_plan;
            if !*last_active {
                *last_active = true;
                on_status(ConfigWatcherStatus::active(config_path_str.to_string()));
            }
        }
        Err(err_msg) => {
            if *last_active {
                *last_active = false;
                on_status(ConfigWatcherStatus::failed(
                    Some(config_path_str.to_string()),
                    err_msg,
                ));
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run_config_watch_loop<G, S>(
    mut watcher: RecommendedWatcher,
    rx: mpsc::Receiver<WatcherMsg>,
    config_dir: PathBuf,
    config_file: PathBuf,
    config_path_str: String,
    mut plan: WatchPlan,
    mut active_dirs: HashMap<PathBuf, Option<DirIdentity>>,
    initial_snapshot: ConfigSnapshot,
    debounce: Duration,
    on_change: G,
    on_status: S,
) where
    G: Fn(u64, String) + Send + 'static,
    S: Fn(ConfigWatcherStatus) + Send + 'static,
{
    let mut last_settled = initial_snapshot;
    let mut generation: u64 = 0;
    let mut pending_deadline: Option<Instant> = None;
    let mut last_active = true;

    loop {
        let msg = match pending_deadline {
            Some(deadline) => {
                let wait = deadline.saturating_duration_since(Instant::now());
                match rx.recv_timeout(wait) {
                    Ok(m) => Some(m),
                    Err(RecvTimeoutError::Timeout) => None,
                    Err(RecvTimeoutError::Disconnected) => break,
                }
            }
            None => match rx.recv() {
                Ok(m) => Some(m),
                Err(_) => break,
            },
        };

        match msg {
            Some(WatcherMsg::Stop) => break,
            Some(WatcherMsg::Error(err_msg)) => {
                let new_plan = compute_watch_plan(&config_dir, &config_file);
                let detail = match sync_watched_dirs(&mut watcher, &mut active_dirs, &new_plan.os_dirs)
                {
                    Ok(()) => {
                        plan = new_plan;
                        err_msg
                    }
                    Err(rearm_err) => format!("{err_msg} ({rearm_err})"),
                };
                last_active = false;
                on_status(ConfigWatcherStatus::failed(
                    Some(config_path_str.clone()),
                    detail,
                ));
            }
            Some(WatcherMsg::Event(ev)) => {
                let relevance = classify_event(&ev, &plan);
                if relevance == EventRelevance::Ignore {
                    continue;
                }

                rearm_watches(
                    &mut watcher,
                    &mut active_dirs,
                    &mut plan,
                    &config_dir,
                    &config_file,
                    &config_path_str,
                    &mut last_active,
                    &on_status,
                );

                let should_schedule = match relevance {
                    EventRelevance::DirectConfigChange => true,
                    EventRelevance::DirOrAncestorChange => {
                        ConfigSnapshot::capture(&config_file) != last_settled
                    }
                    EventRelevance::Ignore => false,
                };

                if should_schedule {
                    pending_deadline = Some(Instant::now() + debounce);
                }
            }
            None => {
                // Debounce window settled.
                pending_deadline = None;
                rearm_watches(
                    &mut watcher,
                    &mut active_dirs,
                    &mut plan,
                    &config_dir,
                    &config_file,
                    &config_path_str,
                    &mut last_active,
                    &on_status,
                );
                last_settled = ConfigSnapshot::capture(&config_file);
                let fingerprint = last_settled.fingerprint(&config_file);
                generation = generation.saturating_add(1);
                on_change(generation, fingerprint);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;
    use uuid::Uuid;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(label: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("pt-config-watch-{label}-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&path).expect("create temp dir");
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

    fn wait_for_gen(counter: &Arc<AtomicU64>, expected: u64, timeout: Duration) -> u64 {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let cur = counter.load(Ordering::SeqCst);
            if cur >= expected {
                return cur;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        counter.load(Ordering::SeqCst)
    }

    #[test]
    fn watcher_coalesces_atomic_save_burst_and_ignores_unrelated_files() {
        let root = TempDir::new("atomic-burst");
        let cfg_dir = root.path().join("cfg");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, "provider: A\n").unwrap();

        let gens = Arc::new(AtomicU64::new(0));
        let gens_cb = Arc::clone(&gens);
        let _handle = ConfigWatcherHandle::start(
            cfg_dir.clone(),
            cfg_file.clone(),
            Duration::from_millis(60),
            move |g| {
                gens_cb.store(g, Ordering::SeqCst);
            },
            |_| {},
        )
        .expect("start watcher");

        std::fs::write(cfg_dir.join("unrelated.txt"), "hello").unwrap();
        std::thread::sleep(Duration::from_millis(150));
        assert_eq!(gens.load(Ordering::SeqCst), 0);

        for i in 0..4 {
            let tmp = cfg_dir.join(format!("config.yaml.tmp.{i}"));
            std::fs::write(&tmp, format!("provider: B{i}\n")).unwrap();
            std::fs::rename(&tmp, &cfg_file).unwrap();
            std::thread::sleep(Duration::from_millis(10));
        }
        let g1 = wait_for_gen(&gens, 1, Duration::from_secs(3));
        assert_eq!(g1, 1, "burst should coalesce to generation 1");
    }

    #[test]
    fn watcher_rearms_when_missing_config_dir_is_created() {
        let root = TempDir::new("missing-dir");
        let cfg_dir = root.path().join("nested").join("polytoken");
        let cfg_file = cfg_dir.join("config.yaml");

        let gens = Arc::new(AtomicU64::new(0));
        let gens_cb = Arc::clone(&gens);
        let _handle = ConfigWatcherHandle::start(
            cfg_dir.clone(),
            cfg_file.clone(),
            Duration::from_millis(40),
            move |g| {
                gens_cb.store(g, Ordering::SeqCst);
            },
            |_| {},
        )
        .expect("start watcher on ancestor");

        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::write(&cfg_file, "provider: A\n").unwrap();
        assert!(
            wait_for_gen(&gens, 1, Duration::from_secs(3)) >= 1,
            "creating config_dir and config.yaml should advance generation"
        );

        let before = gens.load(Ordering::SeqCst);
        std::fs::write(&cfg_file, "provider: B\n").unwrap();
        assert!(
            wait_for_gen(&gens, before + 1, Duration::from_secs(3)) > before,
            "subsequent edit after rearm should advance generation"
        );
    }

    #[test]
    fn watcher_rearms_on_same_path_config_dir_rename_and_recreate() {
        let root = TempDir::new("same-path-recreate");
        let cfg_dir = root.path().join("cfg");
        let backup_dir = root.path().join("cfg.bak");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        let cfg_file = cfg_dir.join("config.yaml");
        std::fs::write(&cfg_file, "provider: A\n").unwrap();

        let gens = Arc::new(AtomicU64::new(0));
        let gens_cb = Arc::clone(&gens);
        let _handle = ConfigWatcherHandle::start(
            cfg_dir.clone(),
            cfg_file.clone(),
            Duration::from_millis(40),
            move |g| {
                gens_cb.store(g, Ordering::SeqCst);
            },
            |_| {},
        )
        .expect("start watcher");

        // Rename config_dir away and recreate a brand-new directory at the exact same path.
        std::fs::rename(&cfg_dir, &backup_dir).unwrap();
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::write(&cfg_file, "provider: B\n").unwrap();
        let g1 = wait_for_gen(&gens, 1, Duration::from_secs(3));
        assert!(g1 >= 1, "recreating config_dir should advance generation");

        // A second independent config save inside the newly created inode MUST be detected!
        std::thread::sleep(Duration::from_millis(80));
        let before = gens.load(Ordering::SeqCst);
        let tmp = cfg_dir.join("config.yaml.tmp");
        std::fs::write(&tmp, "provider: C\n").unwrap();
        std::fs::rename(&tmp, &cfg_file).unwrap();
        let g2 = wait_for_gen(&gens, before + 1, Duration::from_secs(3));
        assert!(
            g2 > before,
            "second save inside recreated config_dir must be detected (got {g2}, expected > {before})"
        );
    }

    #[cfg(unix)]
    #[test]
    fn watcher_follows_symlink_target_edits_and_replacements() {
        use std::os::unix::fs::symlink;

        let root = TempDir::new("symlink");
        let cfg_dir = root.path().join("cfg");
        let targets_a = root.path().join("targets_a");
        let targets_b = root.path().join("targets_b");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&targets_a).unwrap();
        std::fs::create_dir_all(&targets_b).unwrap();

        let target_a = targets_a.join("real.yaml");
        let target_b = targets_b.join("real_b.yaml");
        std::fs::write(&target_a, "provider: A\n").unwrap();
        std::fs::write(&target_b, "provider: C\n").unwrap();

        let cfg_file = cfg_dir.join("config.yaml");
        symlink(&target_a, &cfg_file).unwrap();

        let gens = Arc::new(AtomicU64::new(0));
        let gens_cb = Arc::clone(&gens);
        let _handle = ConfigWatcherHandle::start(
            cfg_dir.clone(),
            cfg_file.clone(),
            Duration::from_millis(40),
            move |g| {
                gens_cb.store(g, Ordering::SeqCst);
            },
            |_| {},
        )
        .expect("start watcher");

        let tmp = targets_a.join("real.yaml.tmp");
        std::fs::write(&tmp, "provider: B\n").unwrap();
        std::fs::rename(&tmp, &target_a).unwrap();
        let g1 = wait_for_gen(&gens, 1, Duration::from_secs(3));
        assert!(g1 >= 1, "editing symlink target should advance generation");

        let tmp_link = cfg_dir.join("config.yaml.linktmp");
        symlink(&target_b, &tmp_link).unwrap();
        std::fs::rename(&tmp_link, &cfg_file).unwrap();
        let g2 = wait_for_gen(&gens, g1 + 1, Duration::from_secs(3));
        assert!(
            g2 > g1,
            "replacing symlink target should advance generation"
        );

        std::fs::write(&target_b, "provider: D\n").unwrap();
        let g3 = wait_for_gen(&gens, g2 + 1, Duration::from_secs(3));
        assert!(
            g3 > g2,
            "editing newly rearmed symlink target should advance generation"
        );
    }

    #[test]
    fn config_fingerprint_is_deterministic_and_tracks_existence_content_and_symlink() {
        let root = TempDir::new("fingerprint");
        let cfg_dir = root.path().join("cfg");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        let cfg_file = cfg_dir.join("config.yaml");

        // Missing file has a deterministic fingerprint.
        let fp_missing_1 = compute_config_fingerprint(&cfg_file);
        let fp_missing_2 = compute_config_fingerprint(&cfg_file);
        assert_eq!(fp_missing_1, fp_missing_2);
        assert_eq!(fp_missing_1.len(), 64);

        // Creating an empty file differs from missing.
        std::fs::write(&cfg_file, "").unwrap();
        let fp_empty = compute_config_fingerprint(&cfg_file);
        assert_ne!(fp_empty, fp_missing_1);

        // Editing content changes the fingerprint, and repeating returns the same value.
        std::fs::write(&cfg_file, "provider: A\n").unwrap();
        let fp_a1 = compute_config_fingerprint(&cfg_file);
        let fp_a2 = compute_config_fingerprint(&cfg_file);
        assert_eq!(fp_a1, fp_a2);
        assert_ne!(fp_a1, fp_empty);

        std::fs::write(&cfg_file, "provider: B\n").unwrap();
        let fp_b = compute_config_fingerprint(&cfg_file);
        assert_ne!(fp_b, fp_a1);

        // Deleting returns to the missing fingerprint.
        std::fs::remove_file(&cfg_file).unwrap();
        assert_eq!(compute_config_fingerprint(&cfg_file), fp_missing_1);
    }

    #[test]
    fn save_during_watcher_startup_is_never_silently_lost() {
        let root = TempDir::new("startup-race");
        let cfg_dir = root.path().join("cfg");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        let cfg_file = cfg_dir.join("config.yaml");

        // Case 1: Save A -> B occurs after OS watcher is armed, before baseline snapshot is captured.
        // The returned post-arm baseline fingerprint MUST reflect B (not stale A).
        std::fs::write(&cfg_file, "provider: A\n").unwrap();
        let fp_a = compute_config_fingerprint(&cfg_file);
        let cfg_file_write_1 = cfg_file.clone();
        let (_handle1, returned_fp_1) = ConfigWatcherHandle::start_with_fingerprint_impl(
            cfg_dir.clone(),
            cfg_file.clone(),
            Duration::from_millis(30),
            |_gen, _fp| {},
            |_| {},
            move || {
                let tmp = cfg_file_write_1.with_extension("yaml.tmp");
                std::fs::write(&tmp, "provider: B\n").unwrap();
                std::fs::rename(&tmp, &cfg_file_write_1).unwrap();
            },
            || {},
        )
        .expect("start watcher case 1");
        let fp_b = compute_config_fingerprint(&cfg_file);
        assert_ne!(fp_a, fp_b);
        assert_eq!(
            returned_fp_1, fp_b,
            "post-arm baseline fingerprint must include save that occurred during startup"
        );
        drop(_handle1);

        // Case 2: Save B -> C occurs after baseline snapshot is captured, before the worker loop
        // even starts polling. Because the OS watch was already armed before baseline capture,
        // the returned fingerprint is B and the buffered OS event MUST emit C via on_change.
        let observed_fp = Arc::new(std::sync::Mutex::new(None::<String>));
        let observed_fp_cb = Arc::clone(&observed_fp);
        let gens = Arc::new(AtomicU64::new(0));
        let gens_cb = Arc::clone(&gens);
        let cfg_file_write_2 = cfg_file.clone();
        let (_handle2, returned_fp_2) = ConfigWatcherHandle::start_with_fingerprint_impl(
            cfg_dir.clone(),
            cfg_file.clone(),
            Duration::from_millis(30),
            move |g, fp| {
                *observed_fp_cb.lock().unwrap() = Some(fp);
                gens_cb.store(g, Ordering::SeqCst);
            },
            |_| {},
            || {},
            move || {
                let tmp = cfg_file_write_2.with_extension("yaml.tmp");
                std::fs::write(&tmp, "provider: C\n").unwrap();
                std::fs::rename(&tmp, &cfg_file_write_2).unwrap();
            },
        )
        .expect("start watcher case 2");
        let fp_c = compute_config_fingerprint(&cfg_file);
        assert_ne!(fp_b, fp_c);
        assert_eq!(
            returned_fp_2, fp_b,
            "baseline fingerprint captured before save C should be B"
        );
        let g = wait_for_gen(&gens, 1, Duration::from_secs(3));
        assert!(
            g >= 1,
            "buffered save C after baseline snapshot must trigger on_change"
        );
        assert_eq!(
            observed_fp.lock().unwrap().as_deref(),
            Some(fp_c.as_str()),
            "emitted fingerprint must reflect save C"
        );
    }
}

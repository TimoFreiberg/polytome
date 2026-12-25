//! Scoped, debounced local filesystem watcher backed by `notify` and `StreamHub`.
//!
//! Watches only explicitly registered relative paths (expanded dirs & open files)
//! non-recursively inside `project_root`, rejecting path escapes and coalescing
//! bursts onto `fs_watch:<watch_id>`.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender, TrySendError};
use std::sync::{Arc, Mutex as StdMutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use pt_bridge::{FsWatchEvent, FsWatchEventKind, FsWatchResponse};
use thiserror::Error;
use uuid::Uuid;

use crate::stream_hub::StreamHub;

pub const DEFAULT_DEBOUNCE: Duration = Duration::from_millis(120);
pub const MAX_PENDING_WATCH_PATHS: usize = 256;
pub const RAW_EVENT_CHANNEL_CAPACITY: usize = 512;
pub const MAX_SYMLINK_HOPS: usize = 32;

#[derive(Debug, Error)]
pub enum WatcherError {
    #[error("file watching is not available over SSH yet ({0})")]
    UnsupportedRemote(String),
    #[error("path escapes project root: {0}")]
    PathOutsideRoot(String),
    #[error("invalid path: {0}")]
    InvalidPath(String),
    #[error("path not found: {0}")]
    NotFound(String),
    #[error("not a directory: {0}")]
    NotADirectory(String),
    #[error("watch not found: {0}")]
    WatchNotFound(String),
    #[error("watcher error: {0}")]
    Notify(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

enum WorkerMsg {
    Event(Event),
    Rescan,
    Stop,
}

#[derive(Default)]
struct WatchScope {
    canon_root: PathBuf,
    watched_dirs: HashSet<String>,
    watched_files: HashSet<String>,
    aliases: HashMap<PathBuf, HashSet<String>>,
    links: HashSet<PathBuf>,
    backend: Option<Backend>,
}

struct Backend {
    watcher: RecommendedWatcher,
    os_dirs: HashSet<PathBuf>,
    paths: Vec<String>,
}

struct ResolvedScope {
    watched_dirs: HashSet<String>,
    watched_files: HashSet<String>,
    aliases: HashMap<PathBuf, HashSet<String>>,
    links: HashSet<PathBuf>,
    os_dirs: HashSet<PathBuf>,
}

struct ActiveWatch {
    stream_name: String,
    scope: Arc<StdMutex<WatchScope>>,
    tx: SyncSender<WorkerMsg>,
    shutdown: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl ActiveWatch {
    fn shutdown(mut self, streams: &StreamHub) {
        self.shutdown.store(true, Ordering::Release);
        let _ = self.tx.try_send(WorkerMsg::Stop);
        drop(self.scope);
        drop(self.tx);
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
        streams.close(&self.stream_name, Some("unwatched".into()));
    }
}

fn enqueue_raw_msg(tx: &SyncSender<WorkerMsg>, overflow: &AtomicBool, msg: WorkerMsg) {
    match tx.try_send(msg) {
        Ok(()) => {}
        Err(TrySendError::Full(_)) => {
            overflow.store(true, Ordering::Release);
        }
        Err(TrySendError::Disconnected(_)) => {}
    }
}

pub struct FsWatcherManager {
    streams: StreamHub,
    debounce: Duration,
    watches: StdMutex<HashMap<String, ActiveWatch>>,
}

impl FsWatcherManager {
    pub fn new(streams: StreamHub) -> Self {
        Self::with_debounce(streams, DEFAULT_DEBOUNCE)
    }

    pub fn with_debounce(streams: StreamHub, debounce: Duration) -> Self {
        Self { streams, debounce, watches: StdMutex::new(HashMap::new()) }
    }

    pub fn start(&self, host_id: &str, project_root: &Path, paths: &[String]) -> Result<FsWatchResponse, WatcherError> {
        if host_id != "local" {
            return Err(WatcherError::UnsupportedRemote(host_id.to_string()));
        }
        let canon_root = canonicalize_root(project_root)?;
        let watch_id = format!("watch-{}", Uuid::new_v4().simple());
        let stream_name = format!("fs_watch:{watch_id}");
        let (tx, rx) = mpsc::sync_channel::<WorkerMsg>(RAW_EVENT_CHANNEL_CAPACITY);
        let overflow = Arc::new(AtomicBool::new(false));
        let shutdown = Arc::new(AtomicBool::new(false));
        let cb_tx = tx.clone();
        let cb_overflow = Arc::clone(&overflow);
        let watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            let msg = match res {
                Ok(ev) => WorkerMsg::Event(ev),
                Err(_) => WorkerMsg::Rescan,
            };
            enqueue_raw_msg(&cb_tx, &cb_overflow, msg);
        })
        .map_err(|e| WatcherError::Notify(e.to_string()))?;
        let mut scope = WatchScope {
            canon_root,
            backend: Some(Backend { watcher, os_dirs: HashSet::new(), paths: Vec::new() }),
            ..Default::default()
        };
        scope.update(paths, false)?;
        let scope = Arc::new(StdMutex::new(scope));

        let (w_streams, w_name, w_scope, debounce) =
            (self.streams.clone(), stream_name.clone(), Arc::clone(&scope), self.debounce);
        let w_overflow = Arc::clone(&overflow);
        let w_shutdown = Arc::clone(&shutdown);
        let worker = std::thread::Builder::new()
            .name(format!("pt-fs-watch-{}", &watch_id[..watch_id.len().min(14)]))
            .spawn(move || {
                run_debounce_loop(rx, w_scope, w_streams, w_name, debounce, w_overflow, w_shutdown)
            })
            .map_err(WatcherError::Io)?;

        self.watches.lock().expect("watcher lock").insert(watch_id.clone(), ActiveWatch {
            stream_name: stream_name.clone(), scope, tx, shutdown, worker: Some(worker),
        });
        Ok(FsWatchResponse { watch_id, stream_name })
    }

    pub fn update(&self, watch_id: &str, paths: &[String]) -> Result<(), WatcherError> {
        let mut watches = self.watches.lock().expect("watcher lock");
        let active = watches.get_mut(watch_id).ok_or_else(|| WatcherError::WatchNotFound(watch_id.into()))?;
        let mut scope = active.scope.lock().expect("watch scope lock");
        scope.update(paths, false)
    }

    pub fn stop(&self, watch_id: &str) -> Result<(), WatcherError> {
        let active = self.watches.lock().expect("watcher lock").remove(watch_id)
            .ok_or_else(|| WatcherError::WatchNotFound(watch_id.into()))?;
        active.shutdown(&self.streams);
        Ok(())
    }

    pub fn stop_all(&self) -> usize {
        let drained: Vec<_> = self.watches.lock().expect("watcher lock").drain().map(|(_, v)| v).collect();
        let count = drained.len();
        for active in drained { active.shutdown(&self.streams); }
        count
    }

    pub fn active_count(&self) -> usize {
        self.watches.lock().expect("watcher lock").len()
    }
}

impl Drop for FsWatcherManager {
    fn drop(&mut self) { let _ = self.stop_all(); }
}

impl WatchScope {
    fn update(&mut self, paths: &[String], refreshing: bool) -> Result<(), WatcherError> {
        let resolved = resolve_scope(&self.canon_root, paths, refreshing)?;
        let backend = self.backend.as_mut().expect("watch backend");
        sync_os_dirs(
            &mut backend.watcher,
            &mut backend.os_dirs,
            &resolved.os_dirs,
            |watcher, old_dir| match watcher.unwatch(old_dir) {
                Ok(()) => Ok(()),
                Err(e) if matches!(e.kind, notify::ErrorKind::WatchNotFound) => Ok(()),
                Err(e) => Err(e.to_string()),
            },
            |watcher, new_dir| {
                watcher
                    .watch(new_dir, RecursiveMode::NonRecursive)
                    .map_err(|e| e.to_string())
            },
        )?;
        backend.paths = paths.to_vec();
        self.watched_dirs = resolved.watched_dirs;
        self.watched_files = resolved.watched_files;
        self.aliases = resolved.aliases;
        self.links = resolved.links;
        Ok(())
    }

    fn refresh(&mut self) -> Result<(), WatcherError> {
        if let Some(backend) = &self.backend {
            self.update(&backend.paths.clone(), true)?;
        }
        Ok(())
    }
}

fn sync_os_dirs<T, U, W>(
    target: &mut T,
    os_dirs: &mut HashSet<PathBuf>,
    desired: &HashSet<PathBuf>,
    mut unwatch: U,
    mut watch: W,
) -> Result<(), WatcherError>
where
    U: FnMut(&mut T, &Path) -> Result<(), String>,
    W: FnMut(&mut T, &Path) -> Result<(), String>,
{
    let to_add: Vec<PathBuf> = desired.difference(os_dirs).cloned().collect();
    let to_remove: Vec<PathBuf> = os_dirs.difference(desired).cloned().collect();

    // Stage new replacement OS watches before removing obsolete ones so a failure
    // rolls back cleanly without dropping existing watches.
    let mut added: Vec<PathBuf> = Vec::with_capacity(to_add.len());
    for new_dir in to_add {
        if let Err(e) = watch(target, &new_dir) {
            for rollback_dir in added.into_iter().rev() {
                if unwatch(target, &rollback_dir).is_err() {
                    os_dirs.insert(rollback_dir);
                }
            }
            return Err(WatcherError::Notify(format!("{}: {e}", new_dir.display())));
        }
        added.push(new_dir);
    }
    for dir in added {
        os_dirs.insert(dir);
    }

    for old_dir in to_remove {
        unwatch(target, &old_dir)
            .map_err(|e| WatcherError::Notify(format!("{}: {e}", old_dir.display())))?;
        os_dirs.remove(&old_dir);
    }
    Ok(())
}

fn canonicalize_root(root: &Path) -> Result<PathBuf, WatcherError> {
    let canon = std::fs::canonicalize(root).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound { WatcherError::NotFound(root.display().to_string()) }
        else { WatcherError::Io(e) }
    })?;
    if !canon.is_dir() { return Err(WatcherError::NotADirectory(root.display().to_string())); }
    Ok(canon)
}

fn parse_rel_path(rel_path: &str) -> Result<PathBuf, WatcherError> {
    if rel_path.contains('\0') { return Err(WatcherError::InvalidPath("path contains NUL byte".into())); }
    if rel_path.starts_with('/') || rel_path.starts_with('\\') {
        return Err(WatcherError::PathOutsideRoot(rel_path.into()));
    }
    let mut clean = PathBuf::new();
    for comp in Path::new(rel_path).components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(part) => clean.push(part),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(WatcherError::PathOutsideRoot(rel_path.into()));
            }
        }
    }
    Ok(clean)
}

fn rel_to_slash(path: &Path) -> String {
    path.components()
        .filter_map(|c| match c { Component::Normal(s) => Some(s.to_string_lossy().into_owned()), _ => None })
        .collect::<Vec<_>>()
        .join("/")
}

fn parent_rel_path(rel: &str) -> &str {
    rel.rfind('/').map_or("", |idx| &rel[..idx])
}

fn is_vcs_internal(rel: &str) -> bool {
    rel == ".git" || rel.starts_with(".git/") || rel == ".jj" || rel.starts_with(".jj/")
}

enum PathStep {
    Parent,
    Normal(OsString),
}

fn push_front_steps(queue: &mut VecDeque<PathStep>, steps: Vec<PathStep>) {
    for step in steps.into_iter().rev() {
        queue.push_front(step);
    }
}

fn push_front_components(queue: &mut VecDeque<PathStep>, path: &Path) -> Result<(), ()> {
    let mut steps = Vec::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => steps.push(PathStep::Parent),
            Component::Normal(part) => steps.push(PathStep::Normal(part.to_os_string())),
            Component::RootDir | Component::Prefix(_) => return Err(()),
        }
    }
    push_front_steps(queue, steps);
    Ok(())
}

/// Normalize an absolute symlink target to the earliest ancestor prefix that
/// canonicalizes inside `canon_root`, returning `(canonical_prefix, tail_steps)`
/// so all remaining path components are walked through the component queue.
fn normalize_absolute_target(canon_root: &Path, target: &Path) -> Option<(PathBuf, Vec<PathStep>)> {
    let collect_tail = |tail_comps: &[Component<'_>]| -> Option<Vec<PathStep>> {
        let mut steps = Vec::new();
        for comp in tail_comps {
            match comp {
                Component::CurDir => {}
                Component::ParentDir => steps.push(PathStep::Parent),
                Component::Normal(part) => steps.push(PathStep::Normal(part.to_os_string())),
                Component::RootDir | Component::Prefix(_) => return None,
            }
        }
        Some(steps)
    };

    if let Ok(tail) = target.strip_prefix(canon_root) {
        let tail_comps: Vec<Component<'_>> = tail.components().collect();
        return collect_tail(&tail_comps).map(|steps| (canon_root.to_path_buf(), steps));
    }

    let comps: Vec<Component<'_>> = target.components().collect();
    let mut candidate = PathBuf::new();
    for (idx, comp) in comps.iter().enumerate() {
        candidate.push(comp.as_os_str());
        if let Ok(canon) = std::fs::canonicalize(&candidate) {
            if canon.starts_with(canon_root) {
                return collect_tail(&comps[idx + 1..]).map(|steps| (canon, steps));
            }
        }
    }
    None
}

fn resolve_scope(canon_root: &Path, paths: &[String], refreshing: bool) -> Result<ResolvedScope, WatcherError> {
    let (mut watched_dirs, mut watched_files, mut os_dirs) = (HashSet::new(), HashSet::new(), HashSet::new());
    let mut aliases = HashMap::<PathBuf, HashSet<String>>::new();
    let mut links = HashSet::new();
    'paths: for raw in paths {
        let clean = parse_rel_path(raw)?;
        let rel_str = rel_to_slash(&clean);
        let mut prefix = canon_root.to_path_buf();
        let mut queue = VecDeque::new();
        let _ = push_front_components(&mut queue, &clean);
        let mut hops = 0usize;

        while let Some(step) = queue.pop_front() {
            match step {
                PathStep::Parent => {
                    if prefix == canon_root {
                        if refreshing {
                            watched_files.insert(rel_str);
                            continue 'paths;
                        }
                        return Err(WatcherError::PathOutsideRoot(rel_str));
                    }
                    prefix.pop();
                    continue;
                }
                PathStep::Normal(part) => {
                    prefix.push(part);
                }
            }

            let meta = match std::fs::symlink_metadata(&prefix) {
                Ok(meta) => meta,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound && !refreshing => continue 'paths,
                Err(_) if refreshing => {
                    // Keep watching for recreation between unlink and symlink.
                    if let Some(parent) = prefix.parent().filter(|p| p.starts_with(canon_root)) {
                        os_dirs.insert(parent.to_owned());
                    }
                    links.insert(prefix.clone());
                    aliases.entry(prefix).or_default().insert(rel_str.clone());
                    watched_files.insert(rel_str);
                    continue 'paths;
                }
                Err(e) => return Err(WatcherError::Io(e)),
            };

            if meta.file_type().is_symlink() {
                let Some(parent) = prefix.parent().filter(|p| p.starts_with(canon_root)) else {
                    if refreshing {
                        watched_files.insert(rel_str);
                        continue 'paths;
                    }
                    return Err(WatcherError::PathOutsideRoot(rel_str));
                };
                os_dirs.insert(parent.to_owned());
                links.insert(prefix.clone());
                aliases.entry(prefix.clone()).or_default().insert(rel_str.clone());

                if hops >= MAX_SYMLINK_HOPS {
                    if refreshing {
                        watched_files.insert(rel_str);
                        continue 'paths;
                    }
                    return Err(WatcherError::InvalidPath(format!(
                        "too many symlink levels: {rel_str}"
                    )));
                }
                hops += 1;

                let target = match std::fs::read_link(&prefix) {
                    Ok(target) => target,
                    Err(_) if refreshing => {
                        watched_files.insert(rel_str);
                        continue 'paths;
                    }
                    Err(e) => return Err(WatcherError::Io(e)),
                };

                if target.is_absolute() {
                    if let Some((canon_prefix, tail_steps)) =
                        normalize_absolute_target(canon_root, &target)
                    {
                        prefix = canon_prefix;
                        push_front_steps(&mut queue, tail_steps);
                    } else if refreshing {
                        watched_files.insert(rel_str);
                        continue 'paths;
                    } else {
                        return Err(WatcherError::PathOutsideRoot(rel_str));
                    }
                } else {
                    prefix = parent.to_path_buf();
                    if push_front_components(&mut queue, &target).is_err() {
                        if refreshing {
                            watched_files.insert(rel_str);
                            continue 'paths;
                        }
                        return Err(WatcherError::PathOutsideRoot(rel_str));
                    }
                }
            }
        }
        let canon = match std::fs::canonicalize(&prefix) {
            Ok(canon) => canon,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !refreshing => continue 'paths,
            Err(_) if refreshing => {
                if let Some(parent) = prefix.parent() {
                    os_dirs.insert(parent.to_owned());
                }
                links.insert(prefix.clone());
                aliases.entry(prefix).or_default().insert(rel_str.clone());
                watched_files.insert(rel_str);
                continue 'paths;
            }
            Err(e) => return Err(WatcherError::Io(e)),
        };
        if !canon.starts_with(canon_root) { return Err(WatcherError::PathOutsideRoot(rel_str)); }
        if canon != canon_root.join(&clean) {
            aliases.entry(canon.clone()).or_default().insert(rel_str.clone());
        }
        if canon.is_dir() {
            watched_dirs.insert(rel_str);
            os_dirs.insert(canon);
        } else {
            let parent = canon.parent().ok_or_else(|| WatcherError::PathOutsideRoot(rel_str.clone()))?;
            if !parent.starts_with(canon_root) { return Err(WatcherError::PathOutsideRoot(rel_str)); }
            watched_files.insert(rel_str);
            os_dirs.insert(parent.to_path_buf());
        }
    }
    Ok(ResolvedScope { watched_dirs, watched_files, os_dirs, aliases, links })
}

fn merge_kind(prev: Option<FsWatchEventKind>, next: FsWatchEventKind) -> FsWatchEventKind {
    match (prev, next) {
        (Some(FsWatchEventKind::Created), FsWatchEventKind::Changed) => FsWatchEventKind::Created,
        (Some(FsWatchEventKind::Removed), FsWatchEventKind::Created) => FsWatchEventKind::Changed,
        (_, k) => k,
    }
}

fn fold_event(event: Event, scope: &WatchScope, pending: &mut BTreeMap<String, FsWatchEventKind>, rescan: &mut bool) {
    if *rescan {
        pending.clear();
        return;
    }
    if event.need_rescan() {
        *rescan = true;
        pending.clear();
        return;
    }
    let base_kind = match event.kind {
        EventKind::Access(_) => return,
        EventKind::Create(_) => Some(FsWatchEventKind::Created),
        EventKind::Remove(_) => Some(FsWatchEventKind::Removed),
        EventKind::Modify(ModifyKind::Name(_)) => None,
        EventKind::Modify(_) | EventKind::Any | EventKind::Other => Some(FsWatchEventKind::Changed),
    };
    for path in event.paths {
        let Ok(rel) = path.strip_prefix(&scope.canon_root) else { continue };
        let mut visible = HashSet::from([rel_to_slash(rel)]);
        if let Some(aliases) = scope.aliases.get(&path) {
            visible.extend(aliases.iter().cloned());
        }
        if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
            if let Some(dirs) = scope.aliases.get(parent) {
                for dir in dirs.iter().filter(|dir| scope.watched_dirs.contains(*dir)) {
                    visible.insert(format!("{dir}/{}", name.to_string_lossy()));
                }
            }
        }
        for rel_path in visible {
            if rel_path.is_empty() { continue; }
            let in_file = scope.watched_files.contains(&rel_path);
            let is_dir = scope.watched_dirs.contains(&rel_path);
            if is_vcs_internal(&rel_path) && !in_file && !is_dir { continue; }
            let in_dir = scope.watched_dirs.contains(parent_rel_path(&rel_path));
            if !in_file && !in_dir && !is_dir { continue; }
            let kind = if !path.exists() {
                FsWatchEventKind::Removed
            } else {
                match base_kind {
                    Some(FsWatchEventKind::Removed) => FsWatchEventKind::Changed,
                    Some(k) => k,
                    None => if in_file { FsWatchEventKind::Changed } else { FsWatchEventKind::Created },
                }
            };
            if !scope.links.contains(&path) && is_dir && !in_file && !in_dir && kind == FsWatchEventKind::Changed { continue; }
            let merged = merge_kind(pending.get(&rel_path).copied(), kind);
            pending.insert(rel_path, merged);
            if pending.len() > MAX_PENDING_WATCH_PATHS {
                pending.clear();
                *rescan = true;
                return;
            }
        }
    }
}

fn flush_pending(streams: &StreamHub, stream_name: &str, pending: &mut BTreeMap<String, FsWatchEventKind>, rescan: &mut bool) {
    if std::mem::take(rescan) {
        if let Ok(val) = serde_json::to_value(FsWatchEvent { kind: FsWatchEventKind::Rescan, paths: Vec::new() }) {
            streams.push_json(stream_name, val);
        }
    }
    let mut by_kind: BTreeMap<FsWatchEventKind, Vec<String>> = BTreeMap::new();
    for (path, kind) in std::mem::take(pending) { by_kind.entry(kind).or_default().push(path); }
    for kind in [FsWatchEventKind::Created, FsWatchEventKind::Changed, FsWatchEventKind::Removed] {
        if let Some(paths) = by_kind.remove(&kind) {
            if let Ok(val) = serde_json::to_value(FsWatchEvent { kind, paths }) {
                streams.push_json(stream_name, val);
            }
        }
    }
}

fn handle_event(event: Event, scope: &StdMutex<WatchScope>, pending: &mut BTreeMap<String, FsWatchEventKind>, rescan: &mut bool) {
    let mut scope = scope.lock().expect("watch scope lock");
    let refresh = !matches!(event.kind, EventKind::Access(_)) && event.paths.iter().any(|path| {
        scope.links.contains(path) || (path.strip_prefix(&scope.canon_root).is_ok_and(|rel| {
            let rel_str = rel_to_slash(rel);
            scope.watched_files.contains(&rel_str) || scope.watched_dirs.contains(&rel_str)
        }) && path.is_symlink())
    });
    fold_event(event, &scope, pending, rescan);
    if refresh && scope.refresh().is_err() {
        pending.clear();
        *rescan = true;
    }
}

fn run_debounce_loop(
    rx: mpsc::Receiver<WorkerMsg>,
    scope: Arc<StdMutex<WatchScope>>,
    streams: StreamHub,
    stream_name: String,
    debounce: Duration,
    overflow: Arc<AtomicBool>,
    shutdown: Arc<AtomicBool>,
) {
    let flush = |pending: &mut BTreeMap<_, _>, rescan: &mut bool| {
        if *rescan {
            let _ = scope.lock().expect("watch scope lock").refresh();
            pending.clear();
        }
        flush_pending(&streams, &stream_name, pending, rescan);
    };
    let (mut pending, mut rescan, mut deadline) = (BTreeMap::new(), false, None::<Instant>);
    loop {
        if shutdown.load(Ordering::Acquire) {
            break;
        }
        if overflow.swap(false, Ordering::AcqRel) {
            pending.clear();
            rescan = true;
            deadline.get_or_insert_with(|| Instant::now() + debounce);
        }
        if let Some(dl) = deadline {
            let now = Instant::now();
            if now >= dl {
                flush(&mut pending, &mut rescan);
                deadline = None;
                continue;
            }
            match rx.recv_timeout(dl.saturating_duration_since(now)) {
                Ok(msg) => {
                    if shutdown.load(Ordering::Acquire) {
                        break;
                    }
                    match msg {
                        WorkerMsg::Stop => break,
                        WorkerMsg::Rescan => {
                            pending.clear();
                            rescan = true;
                        }
                        WorkerMsg::Event(ev) => {
                            handle_event(
                                ev,
                                &scope,
                                &mut pending,
                                &mut rescan,
                            );
                        }
                    }
                    if Instant::now() >= dl {
                        if overflow.swap(false, Ordering::AcqRel) {
                            pending.clear();
                            rescan = true;
                        }
                        flush(&mut pending, &mut rescan);
                        deadline = None;
                    }
                }
                Err(RecvTimeoutError::Timeout) => {
                    if shutdown.load(Ordering::Acquire) {
                        break;
                    }
                    if overflow.swap(false, Ordering::AcqRel) {
                        pending.clear();
                        rescan = true;
                    }
                    flush(&mut pending, &mut rescan);
                    deadline = None;
                }
                Err(RecvTimeoutError::Disconnected) => break,
            }
        } else {
            match rx.recv() {
                Ok(msg) => {
                    if shutdown.load(Ordering::Acquire) {
                        break;
                    }
                    match msg {
                        WorkerMsg::Stop => break,
                        WorkerMsg::Rescan => {
                            pending.clear();
                            rescan = true;
                            deadline = Some(Instant::now() + debounce);
                        }
                        WorkerMsg::Event(ev) => {
                            handle_event(
                                ev,
                                &scope,
                                &mut pending,
                                &mut rescan,
                            );
                            if !pending.is_empty() || rescan {
                                deadline = Some(Instant::now() + debounce);
                            }
                        }
                    }
                }
                Err(_) => break,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pt_bridge::StreamFrame;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pt-watcher-{label}-{}", Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    async fn recv_event(sub: &mut crate::stream_hub::StreamSubscription, timeout: Duration) -> Option<FsWatchEvent> {
        match tokio::time::timeout(timeout, sub.recv()).await.ok()?? {
            StreamFrame::Json { data, .. } => serde_json::from_value(data).ok(),
            _ => None,
        }
    }

    #[tokio::test]
    async fn debounces_burst_writes_and_reports_add_modify_remove() {
        let root = temp_dir("events");
        let (src, nested) = (root.join("src"), root.join("src/deep"));
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(src.join("a.txt"), "initial\n").unwrap();
        std::fs::write(nested.join("ignored.txt"), "deep\n").unwrap();

        let hub = StreamHub::new();
        let mgr = FsWatcherManager::with_debounce(hub.clone(), Duration::from_millis(80));
        let watch = mgr.start("local", &root, &["src".into()]).unwrap();
        let mut sub = hub.subscribe(&watch.stream_name);
        // On macOS, FSEvents can deliver retroactive directory-creation events from setup
        // (src, src/deep) right after the stream starts; drain them before the burst write.
        while recv_event(&mut sub, Duration::from_millis(200)).await.is_some() {}

        for i in 0..6 { std::fs::write(src.join("a.txt"), format!("burst-{i}\n")).unwrap(); }
        std::fs::write(nested.join("ignored.txt"), "deep-updated\n").unwrap();

        let ev = recv_event(&mut sub, Duration::from_secs(3)).await.expect("coalesced change");
        assert!(matches!(ev.kind, FsWatchEventKind::Changed | FsWatchEventKind::Created));
        assert_eq!(ev.paths, vec!["src/a.txt"]);
        assert!(recv_event(&mut sub, Duration::from_millis(220)).await.is_none());

        std::fs::write(src.join("created.txt"), "hi\n").unwrap();
        let created = recv_event(&mut sub, Duration::from_secs(3)).await.expect("create");
        assert!(created.paths.contains(&"src/created.txt".to_string()));

        std::fs::remove_file(src.join("created.txt")).unwrap();
        let removed = recv_event(&mut sub, Duration::from_secs(3)).await.expect("remove");
        assert_eq!(removed.kind, FsWatchEventKind::Removed);
        assert!(removed.paths.contains(&"src/created.txt".to_string()));

        mgr.update(&watch.watch_id, &["src/a.txt".into()]).unwrap();
        std::fs::write(src.join("sibling.txt"), "ignored\n").unwrap();
        assert!(recv_event(&mut sub, Duration::from_millis(220)).await.is_none());
        std::fs::write(src.join("a.txt"), "file-only\n").unwrap();
        assert_eq!(recv_event(&mut sub, Duration::from_secs(3)).await.unwrap().paths, vec!["src/a.txt"]);

        mgr.stop(&watch.watch_id).unwrap();
        assert_eq!(mgr.active_count(), 0);
        assert!(matches!(tokio::time::timeout(Duration::from_secs(2), sub.recv()).await.unwrap(), Some(StreamFrame::Closed { .. })));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn watches_aliases_and_follows_atomic_link_replacement() {
        use std::os::unix::fs::symlink;
        let root = temp_dir("aliases").canonicalize().unwrap();
        for dir in ["one", "two"] {
            std::fs::create_dir(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("file"), "initial").unwrap();
        }
        symlink("one/file", root.join("alias")).unwrap();
        symlink("one", root.join("dir")).unwrap();
        let hub = StreamHub::new();
        let mgr = FsWatcherManager::with_debounce(hub.clone(), Duration::from_millis(80));
        let watch = mgr.start("local", &root, &["alias".into(), "dir/file".into()]).unwrap();
        let mut sub = hub.subscribe(&watch.stream_name);
        let timeout = Duration::from_secs(3);
        std::fs::write(root.join("one/file"), "first").unwrap();
        assert_eq!(recv_event(&mut sub, timeout).await.unwrap().paths, ["alias", "dir/file"]);

        symlink("two/file", root.join("new")).unwrap();
        std::fs::rename(root.join("new"), root.join("alias")).unwrap();
        assert_eq!(recv_event(&mut sub, timeout).await.unwrap().paths, ["alias"]);
        std::fs::write(root.join("two/file"), "second").unwrap();
        assert_eq!(recv_event(&mut sub, timeout).await.unwrap().paths, ["alias"]);
        std::fs::write(root.join("one/file"), "third").unwrap();
        assert_eq!(recv_event(&mut sub, timeout).await.unwrap().paths, ["dir/file"]);

        mgr.update(&watch.watch_id, &["dir".into()]).unwrap();
        std::fs::write(root.join("one/child"), "new").unwrap();
        assert_eq!(recv_event(&mut sub, timeout).await.unwrap().paths, ["dir/child"]);
        mgr.stop_all();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn watches_chained_symlinks_and_refreshes_on_intermediate_replacement() {
        use std::os::unix::fs::symlink;
        let root = temp_dir("chained-links").canonicalize().unwrap();
        for dir in ["one", "two", "links"] {
            std::fs::create_dir(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("one/file"), "initial-one").unwrap();
        std::fs::write(root.join("two/file"), "initial-two").unwrap();

        // alias -> links/intermediate -> ../one/file
        symlink("../one/file", root.join("links/intermediate")).unwrap();
        symlink("links/intermediate", root.join("alias")).unwrap();

        let hub = StreamHub::new();
        let mgr = FsWatcherManager::with_debounce(hub.clone(), Duration::from_millis(80));
        let watch = mgr.start("local", &root, &["alias".into()]).unwrap();
        let mut sub = hub.subscribe(&watch.stream_name);
        let timeout = Duration::from_secs(3);

        // Initial target write is visible under "alias".
        std::fs::write(root.join("one/file"), "update-one").unwrap();
        assert_eq!(recv_event(&mut sub, timeout).await.unwrap().paths, ["alias"]);

        // Atomically replace the intermediate symlink to point at ../two/file.
        symlink("../two/file", root.join("links/intermediate.new")).unwrap();
        std::fs::rename(
            root.join("links/intermediate.new"),
            root.join("links/intermediate"),
        )
        .unwrap();
        assert_eq!(recv_event(&mut sub, timeout).await.unwrap().paths, ["alias"]);

        // Subsequent writes to two/file emit for "alias" (scope was refreshed).
        std::fs::write(root.join("two/file"), "update-two").unwrap();
        assert_eq!(recv_event(&mut sub, timeout).await.unwrap().paths, ["alias"]);

        // Writes to the old target one/file no longer emit for "alias".
        std::fs::write(root.join("one/file"), "stale-one").unwrap();
        assert!(recv_event(&mut sub, Duration::from_millis(220)).await.is_none());

        mgr.stop_all();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_loops_and_intermediate_link_escapes() {
        use std::os::unix::fs::symlink;
        let root = temp_dir("link-guards").canonicalize().unwrap();
        let outside = temp_dir("link-guards-out").canonicalize().unwrap();
        std::fs::write(outside.join("secret.txt"), "secret").unwrap();

        // Direct loop: loop_a -> loop_b -> loop_a
        symlink("loop_b", root.join("loop_a")).unwrap();
        symlink("loop_a", root.join("loop_b")).unwrap();

        // Intermediate escape: alias -> mid -> outside/secret.txt
        symlink(outside.join("secret.txt"), root.join("mid_escape")).unwrap();
        symlink("mid_escape", root.join("alias_escape")).unwrap();

        // Relative intermediate escape: sub/rel_mid -> ../../<outside>
        std::fs::create_dir(root.join("sub")).unwrap();
        symlink("../../outside", root.join("sub/rel_mid")).unwrap();
        symlink("sub/rel_mid", root.join("alias_rel_escape")).unwrap();

        let mgr = FsWatcherManager::new(StreamHub::new());
        assert!(matches!(
            mgr.start("local", &root, &["loop_a".into()]),
            Err(WatcherError::InvalidPath(_))
        ));
        assert!(matches!(
            mgr.start("local", &root, &["alias_escape".into()]),
            Err(WatcherError::PathOutsideRoot(_))
        ));
        assert!(matches!(
            mgr.start("local", &root, &["alias_rel_escape".into()]),
            Err(WatcherError::PathOutsideRoot(_))
        ));

        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(outside);
    }

    #[test]
    fn rejects_path_escapes_symlinks_and_remote_hosts() {
        let (root, outside) = (temp_dir("sec-root"), temp_dir("sec-out"));
        std::fs::write(outside.join("secret.txt"), "secret").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("escape_link")).unwrap();
            std::os::unix::fs::symlink(outside.join("missing.txt"), root.join("dangling_escape")).unwrap();
            std::os::unix::fs::symlink(&outside, root.join("escape_dir")).unwrap();
        }

        let mgr = FsWatcherManager::new(StreamHub::new());
        assert!(matches!(mgr.start("ssh:mac-mini", &root, &["".into()]), Err(WatcherError::UnsupportedRemote(_))));
        assert!(matches!(mgr.start("local", &root, &["../outside".into()]), Err(WatcherError::PathOutsideRoot(_))));
        assert!(matches!(mgr.start("local", &root, &["/etc/passwd".into()]), Err(WatcherError::PathOutsideRoot(_))));
        assert!(matches!(mgr.start("local", &root, &["bad\0path".into()]), Err(WatcherError::InvalidPath(_))));
        #[cfg(unix)]
        {
            assert!(matches!(mgr.start("local", &root, &["escape_link".into()]), Err(WatcherError::PathOutsideRoot(_))));
            assert!(matches!(mgr.start("local", &root, &["dangling_escape".into()]), Err(WatcherError::PathOutsideRoot(_))));
            assert!(matches!(mgr.start("local", &root, &["escape_dir/missing.txt".into()]), Err(WatcherError::PathOutsideRoot(_))));
        }
        assert_eq!(mgr.active_count(), 0);
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[tokio::test]
    async fn update_skips_deleted_folder_and_watches_new_folder() {
        let root = temp_dir("missing-skip");
        let gone = root.join("src/gone");
        let fresh = root.join("src/fresh");
        std::fs::create_dir_all(&gone).unwrap();
        std::fs::write(gone.join("x.ts"), "export const x = 1;\n").unwrap();

        let hub = StreamHub::new();
        let mgr = FsWatcherManager::with_debounce(hub.clone(), Duration::from_millis(80));
        let watch = mgr.start("local", &root, &["".into(), "src".into(), "src/gone".into()]).unwrap();
        let mut sub = hub.subscribe(&watch.stream_name);
        tokio::time::sleep(Duration::from_millis(60)).await;

        std::fs::remove_dir_all(&gone).unwrap();
        std::fs::create_dir_all(&fresh).unwrap();
        mgr.update(&watch.watch_id, &["".into(), "src".into(), "src/gone".into(), "src/fresh".into()]).unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        while recv_event(&mut sub, Duration::from_millis(80)).await.is_some() {}

        std::fs::write(fresh.join("b.ts"), "export const b = 2;\n").unwrap();
        let ev = recv_event(&mut sub, Duration::from_secs(3)).await.expect("event in new folder");
        assert!(ev.paths.contains(&"src/fresh/b.ts".to_string()), "expected src/fresh/b.ts in {:?}", ev.paths);

        mgr.stop(&watch.watch_id).unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn core_rpc_watch_lifecycle_and_ssh_unsupported_remote() {
        let (root, state_dir, data_dir) = (temp_dir("rpc"), temp_dir("state"), temp_dir("data"));
        std::fs::write(root.join("readme.md"), "hello\n").unwrap();
        let core = crate::Core::with_options(crate::CoreOptions {
            state_dir_override: Some(state_dir.clone()),
            polytoken_data_dir_override: Some(data_dir.clone()),
            ..Default::default()
        }).await.unwrap();

        let ssh = core.rpc(serde_json::json!({ "type": "fs_watch_start", "host_id": "ssh:mac", "project_root": "/srv", "paths": [""] })).await;
        assert_eq!((ssh["ok"].as_bool(), ssh["error"]["code"].as_str()), (Some(false), Some("unsupported_remote")));

        let esc = core.rpc(serde_json::json!({ "type": "fs_watch_start", "host_id": "local", "project_root": root.to_string_lossy(), "paths": ["../x"] })).await;
        assert_eq!((esc["ok"].as_bool(), esc["error"]["code"].as_str()), (Some(false), Some("path_outside_root")));

        let start = core.rpc(serde_json::json!({ "type": "fs_watch_start", "host_id": "local", "project_root": root.to_string_lossy(), "paths": ["", "readme.md"] })).await;
        assert_eq!(start["ok"], true);
        let (wid, stream) = (start["data"]["watch_id"].as_str().unwrap(), start["data"]["stream_name"].as_str().unwrap());
        let mut sub = core.streams().subscribe(stream);
        assert_eq!(core.rpc(serde_json::json!({ "type": "fs_watch_update", "watch_id": wid, "paths": ["readme.md"] })).await["ok"], true);
        assert_eq!(core.rpc(serde_json::json!({ "type": "fs_watch_stop", "watch_id": wid })).await["ok"], true);
        assert!(matches!(tokio::time::timeout(Duration::from_secs(2), sub.recv()).await.unwrap(), Some(StreamFrame::Closed { .. })));
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&state_dir);
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[test]
    fn burst_cap_exceeded_clears_pending_and_sets_rescan() {
        let root = temp_dir("burst-cap");
        let scope = WatchScope {
            canon_root: root.clone(),
            watched_dirs: HashSet::from([String::new()]),
            watched_files: HashSet::new(),
            ..Default::default()
        };
        let mut pending = BTreeMap::new();
        let mut rescan = false;

        // Exactly MAX_PENDING_WATCH_PATHS distinct paths stays under cap.
        let paths_at_cap: Vec<PathBuf> = (0..MAX_PENDING_WATCH_PATHS)
            .map(|i| root.join(format!("file-{i}.txt")))
            .collect();
        fold_event(
            Event {
                kind: EventKind::Create(notify::event::CreateKind::File),
                paths: paths_at_cap,
                attrs: Default::default(),
            },
            &scope,
            &mut pending,
            &mut rescan,
        );
        assert!(!rescan);
        assert_eq!(pending.len(), MAX_PENDING_WATCH_PATHS);

        // One more distinct path exceeds MAX_PENDING_WATCH_PATHS -> clears pending and sets rescan.
        fold_event(
            Event {
                kind: EventKind::Create(notify::event::CreateKind::File),
                paths: vec![root.join("overflow.txt")],
                attrs: Default::default(),
            },
            &scope,
            &mut pending,
            &mut rescan,
        );
        assert!(rescan);
        assert!(pending.is_empty());

        // Subsequent events while rescan is already true keep pending empty.
        fold_event(
            Event {
                kind: EventKind::Create(notify::event::CreateKind::File),
                paths: vec![root.join("after-overflow.txt")],
                attrs: Default::default(),
            },
            &scope,
            &mut pending,
            &mut rescan,
        );
        assert!(rescan);
        assert!(pending.is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_os_dirs_rolls_back_new_watches_on_partial_watch_failure() {
        let keep = PathBuf::from("/proj/keep");
        let old = PathBuf::from("/proj/old");
        let ok_new = PathBuf::from("/proj/ok_new");
        let bad_new = PathBuf::from("/proj/bad_new");

        let mut os_dirs = HashSet::from([keep.clone(), old.clone()]);
        let desired = HashSet::from([keep.clone(), ok_new.clone(), bad_new.clone()]);

        let mut state = (Vec::new(), Vec::new());
        let res = sync_os_dirs(
            &mut state,
            &mut os_dirs,
            &desired,
            |(unwatched, _), d| {
                unwatched.push(d.to_path_buf());
                Ok(())
            },
            |(_, watched), d| {
                if d == bad_new.as_path() {
                    Err("inotify limit reached".into())
                } else {
                    watched.push(d.to_path_buf());
                    Ok(())
                }
            },
        );
        let (unwatched, watched) = state;
        assert!(matches!(res, Err(WatcherError::Notify(_))));
        assert!(os_dirs.contains(&old), "existing old dir must NOT be removed when replacement watch fails");
        assert!(os_dirs.contains(&keep), "retained dir must remain in os_dirs");
        assert!(!os_dirs.contains(&bad_new), "failed dir must not be inserted into os_dirs");
        assert!(!os_dirs.contains(&ok_new), "newly added dir must be rolled back on failure");
        assert_eq!(os_dirs, HashSet::from([keep, old]));
        // Every newly added dir that succeeded before failure must have been unwatched in rollback.
        let unwatched_set: HashSet<_> = unwatched.into_iter().collect();
        let watched_set: HashSet<_> = watched.into_iter().collect();
        assert_eq!(unwatched_set, watched_set);
    }

    #[test]
    fn sync_os_dirs_preserves_os_dirs_on_partial_unwatch_failure() {
        let keep = PathBuf::from("/proj/keep");
        let ok_old = PathBuf::from("/proj/ok_old");
        let bad_old = PathBuf::from("/proj/bad_old");
        let new_dir = PathBuf::from("/proj/new_dir");

        let mut os_dirs = HashSet::from([keep.clone(), ok_old.clone(), bad_old.clone()]);
        let desired = HashSet::from([keep.clone(), new_dir.clone()]);

        let mut state = (Vec::new(), Vec::new());
        let res = sync_os_dirs(
            &mut state,
            &mut os_dirs,
            &desired,
            |(unwatched, _), d| {
                if d == bad_old.as_path() {
                    Err("unwatch failed".into())
                } else {
                    unwatched.push(d.to_path_buf());
                    Ok(())
                }
            },
            |(_, watched), d| {
                watched.push(d.to_path_buf());
                Ok(())
            },
        );
        let (unwatched, watched) = state;
        assert!(matches!(res, Err(WatcherError::Notify(_))));
        assert!(os_dirs.contains(&keep), "retained dir must remain in os_dirs");
        assert!(os_dirs.contains(&bad_old), "failed unwatch dir must remain in os_dirs");
        assert_eq!(watched, vec![new_dir.clone()], "new dir is staged before unwatching old dirs");
        assert!(os_dirs.contains(&new_dir), "staged new dir must be tracked in os_dirs");
        for u in &unwatched {
            assert!(!os_dirs.contains(u), "successfully unwatched dir must be removed from os_dirs");
        }
    }

    #[test]
    fn failed_update_leaves_existing_os_watches_and_logical_scope_consistent() {
        let root = temp_dir("update-rollback");
        let canon_root = canonicalize_root(&root).unwrap();
        let old_dir = canon_root.join("old");
        let new_ok = canon_root.join("new_ok");
        let new_bad = canon_root.join("new_bad");
        std::fs::create_dir_all(&old_dir).unwrap();
        std::fs::create_dir_all(&new_ok).unwrap();
        std::fs::create_dir_all(&new_bad).unwrap();

        let mgr = FsWatcherManager::new(StreamHub::new());
        let watch = mgr.start("local", &root, &["old".into()]).unwrap();
        assert!(mgr.update(&watch.watch_id, &["new_ok".into(), "../bad".into()]).is_err());
        let watches = mgr.watches.lock().unwrap();
        let scope = watches[&watch.watch_id].scope.lock().unwrap();
        assert_eq!(scope.backend.as_ref().unwrap().os_dirs, HashSet::from([old_dir]));
        assert_eq!(scope.watched_dirs, HashSet::from(["old".to_string()]));
        assert!(scope.watched_files.is_empty());
        drop(scope);
        drop(watches);
        mgr.stop_all();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn bounded_ingress_signals_overflow_and_flushes_promptly_under_continuous_traffic() {
        let root = temp_dir("bounded-ingress");
        let canon_root = canonicalize_root(&root).unwrap();
        let file_path = canon_root.join("hot.txt");
        std::fs::write(&file_path, "v0").unwrap();

        // 1. Bounded ingress overflow test: filling the sync_channel sets overflow without blocking
        // and emits a Rescan event on flush.
        {
            let hub = StreamHub::new();
            let stream_name = "fs_watch:overflow-test".to_string();
            let mut sub = hub.subscribe(&stream_name);
            let scope = Arc::new(StdMutex::new(WatchScope {
                canon_root: canon_root.clone(),
                watched_dirs: HashSet::from([String::new()]),
                watched_files: HashSet::new(),
                ..Default::default()
            }));
            let (tx, rx) = mpsc::sync_channel::<WorkerMsg>(4);
            let overflow = Arc::new(AtomicBool::new(false));
            let shutdown = Arc::new(AtomicBool::new(false));

            // Fill channel past capacity before worker starts so TrySendError::Full triggers.
            for _ in 0..8 {
                enqueue_raw_msg(
                    &tx,
                    &overflow,
                    WorkerMsg::Event(Event {
                        kind: EventKind::Modify(ModifyKind::Data(notify::event::DataChange::Any)),
                        paths: vec![file_path.clone()],
                        attrs: Default::default(),
                    }),
                );
            }
            assert!(
                overflow.load(Ordering::Acquire),
                "exceeding bounded channel capacity must set overflow flag"
            );

            let worker_hub = hub.clone();
            let worker_stream = stream_name.clone();
            let worker_overflow = Arc::clone(&overflow);
            let worker_shutdown = Arc::clone(&shutdown);
            let handle = std::thread::spawn(move || {
                run_debounce_loop(
                    rx,
                    scope,
                    worker_hub,
                    worker_stream,
                    Duration::from_millis(30),
                    worker_overflow,
                    worker_shutdown,
                )
            });

            let ev = recv_event(&mut sub, Duration::from_secs(2))
                .await
                .expect("expected Rescan event from overflow");
            assert_eq!(ev.kind, FsWatchEventKind::Rescan);

            shutdown.store(true, Ordering::Release);
            let _ = tx.try_send(WorkerMsg::Stop);
            drop(tx);
            handle.join().expect("worker exit");
        }

        // 2. Continuous event traffic test: debounce deadline flushes promptly without starvation
        // AND shutdown exits immediately without draining queued events.
        {
            let hub = StreamHub::new();
            let stream_name = "fs_watch:continuous-test".to_string();
            let mut sub = hub.subscribe(&stream_name);
            let scope = Arc::new(StdMutex::new(WatchScope {
                canon_root: canon_root.clone(),
                watched_dirs: HashSet::from([String::new()]),
                watched_files: HashSet::new(),
                ..Default::default()
            }));
            let (tx, rx) = mpsc::sync_channel::<WorkerMsg>(RAW_EVENT_CHANNEL_CAPACITY);
            let overflow = Arc::new(AtomicBool::new(false));
            let shutdown = Arc::new(AtomicBool::new(false));

            let worker_hub = hub.clone();
            let worker_stream = stream_name.clone();
            let worker_overflow = Arc::clone(&overflow);
            let worker_shutdown = Arc::clone(&shutdown);
            let worker = std::thread::spawn(move || {
                run_debounce_loop(
                    rx,
                    scope,
                    worker_hub,
                    worker_stream,
                    Duration::from_millis(60),
                    worker_overflow,
                    worker_shutdown,
                )
            });

            let stop_producer = Arc::new(AtomicBool::new(false));
            let prod_stop = Arc::clone(&stop_producer);
            let prod_tx = tx.clone();
            let prod_overflow = Arc::clone(&overflow);
            let prod_path = file_path.clone();
            let producer = std::thread::spawn(move || {
                while !prod_stop.load(Ordering::Relaxed) {
                    enqueue_raw_msg(
                        &prod_tx,
                        &prod_overflow,
                        WorkerMsg::Event(Event {
                            kind: EventKind::Modify(ModifyKind::Data(notify::event::DataChange::Any)),
                            paths: vec![prod_path.clone()],
                            attrs: Default::default(),
                        }),
                    );
                    std::thread::sleep(Duration::from_millis(2));
                }
            });

            // Even under continuous traffic arriving every 2ms (< 60ms debounce),
            // a flush must arrive promptly once the debounce deadline elapses.
            let started = Instant::now();
            let ev = recv_event(&mut sub, Duration::from_millis(800))
                .await
                .expect("expected prompt flush under continuous traffic");
            assert!(
                started.elapsed() < Duration::from_millis(800),
                "flush should not be starved by continuous traffic"
            );
            assert!(matches!(
                ev.kind,
                FsWatchEventKind::Changed | FsWatchEventKind::Rescan
            ));

            // Shutdown must exit promptly even while producer is active.
            let shut_start = Instant::now();
            shutdown.store(true, Ordering::Release);
            let _ = tx.try_send(WorkerMsg::Stop);
            worker.join().expect("worker should exit immediately on shutdown");
            assert!(
                shut_start.elapsed() < Duration::from_millis(500),
                "shutdown should not wait behind queued events"
            );

            stop_producer.store(true, Ordering::Relaxed);
            producer.join().expect("producer exit");
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn absolute_symlink_chain_via_alt_root_watches_intermediate_link_and_refreshes_scope() {
        use std::os::unix::fs::symlink;

        let base = temp_dir("abs-symlink-chain");
        let project = base.join("project");
        let alt_dir = base.join("alt");
        std::fs::create_dir_all(project.join("one")).unwrap();
        std::fs::create_dir_all(project.join("two")).unwrap();
        std::fs::create_dir_all(&alt_dir).unwrap();
        std::fs::write(project.join("one/file"), "v1").unwrap();
        std::fs::write(project.join("two/file"), "v2").unwrap();

        let canon_root = canonicalize_root(&project).unwrap();
        // `/alt/project` -> `canon_root`
        let alt_project = alt_dir.join("project");
        symlink(&canon_root, &alt_project).unwrap();
        // `mid` -> `one` (intermediate symlink inside project)
        let mid = canon_root.join("mid");
        symlink("one", &mid).unwrap();
        // `alias` -> `/alt/project/mid/file` (absolute target not lexically under canon_root)
        let alias = canon_root.join("alias");
        symlink(alt_project.join("mid/file"), &alias).unwrap();

        let resolved = resolve_scope(&canon_root, &["alias".to_string()], false).unwrap();
        assert!(
            resolved.links.contains(&mid),
            "intermediate symlink `mid` must be registered in links"
        );
        assert!(
            resolved.aliases.get(&mid).is_some_and(|a| a.contains("alias")),
            "intermediate symlink `mid` must be aliased to `alias`"
        );
        assert!(resolved.os_dirs.contains(&canon_root));
        assert!(resolved.os_dirs.contains(&canon_root.join("one")));

        // Verify via a live WatchScope backend that replacing `mid -> two` triggers
        // `scope.refresh()` in `handle_event`, updating both `os_dirs` and `aliases`.
        let mgr = FsWatcherManager::new(StreamHub::new());
        let watch = mgr.start("local", &project, &["alias".into()]).unwrap();

        std::fs::remove_file(&mid).unwrap();
        symlink("two", &mid).unwrap();

        let mut pending = BTreeMap::new();
        let mut rescan = false;
        {
            let watches = mgr.watches.lock().unwrap();
            let scope = &watches[&watch.watch_id].scope;
            handle_event(
                Event {
                    kind: EventKind::Create(notify::event::CreateKind::Any),
                    paths: vec![mid.clone()],
                    attrs: Default::default(),
                },
                scope,
                &mut pending,
                &mut rescan,
            );
            assert!(!rescan);
            assert_eq!(pending.get("alias"), Some(&FsWatchEventKind::Created));

            let guard = scope.lock().unwrap();
            assert!(
                guard
                    .aliases
                    .get(&canon_root.join("two/file"))
                    .is_some_and(|a| a.contains("alias")),
                "scope refresh after replacing `mid` must remap `alias` to `two/file`"
            );
            assert!(
                guard.links.contains(&mid),
                "`mid` must remain tracked in links after scope refresh"
            );
            assert!(
                guard
                    .backend
                    .as_ref()
                    .unwrap()
                    .os_dirs
                    .contains(&canon_root.join("two")),
                "scope refresh must update OS watches to include `two`"
            );
        }
        mgr.stop_all();

        let _ = std::fs::remove_dir_all(&base);
    }
}

//! Scoped, debounced local filesystem watcher backed by `notify` and `StreamHub`.
//!
//! Watches only explicitly registered relative paths (expanded dirs & open files)
//! non-recursively inside `project_root`, rejecting path escapes and coalescing
//! bursts onto `fs_watch:<watch_id>`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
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

struct WatchScope {
    canon_root: PathBuf,
    watched_dirs: HashSet<String>,
    watched_files: HashSet<String>,
}

struct ResolvedScope {
    watched_dirs: HashSet<String>,
    watched_files: HashSet<String>,
    os_dirs: HashSet<PathBuf>,
}

struct ActiveWatch {
    stream_name: String,
    canon_root: PathBuf,
    scope: Arc<StdMutex<WatchScope>>,
    os_dirs: HashSet<PathBuf>,
    watcher: RecommendedWatcher,
    tx: Sender<WorkerMsg>,
    worker: Option<JoinHandle<()>>,
}

impl ActiveWatch {
    fn shutdown(mut self, streams: &StreamHub) {
        let _ = self.tx.send(WorkerMsg::Stop);
        drop(self.watcher);
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
        streams.close(&self.stream_name, Some("unwatched".into()));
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
        let resolved = resolve_scope(&canon_root, paths)?;
        let watch_id = format!("watch-{}", Uuid::new_v4().simple());
        let stream_name = format!("fs_watch:{watch_id}");
        let scope = Arc::new(StdMutex::new(WatchScope {
            canon_root: canon_root.clone(),
            watched_dirs: resolved.watched_dirs,
            watched_files: resolved.watched_files,
        }));

        let (tx, rx) = mpsc::channel::<WorkerMsg>();
        let cb_tx = tx.clone();
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            let _ = cb_tx.send(match res { Ok(ev) => WorkerMsg::Event(ev), Err(_) => WorkerMsg::Rescan });
        })
        .map_err(|e| WatcherError::Notify(e.to_string()))?;
        for dir in &resolved.os_dirs {
            watcher.watch(dir, RecursiveMode::NonRecursive)
                .map_err(|e| WatcherError::Notify(format!("{}: {e}", dir.display())))?;
        }

        let (w_streams, w_name, w_scope, debounce) =
            (self.streams.clone(), stream_name.clone(), Arc::clone(&scope), self.debounce);
        let worker = std::thread::Builder::new()
            .name(format!("pt-fs-watch-{}", &watch_id[..watch_id.len().min(14)]))
            .spawn(move || run_debounce_loop(rx, w_scope, w_streams, w_name, debounce))
            .map_err(WatcherError::Io)?;

        self.watches.lock().expect("watcher lock").insert(watch_id.clone(), ActiveWatch {
            stream_name: stream_name.clone(), canon_root, scope, os_dirs: resolved.os_dirs,
            watcher, tx, worker: Some(worker),
        });
        Ok(FsWatchResponse { watch_id, stream_name })
    }

    pub fn update(&self, watch_id: &str, paths: &[String]) -> Result<(), WatcherError> {
        let mut watches = self.watches.lock().expect("watcher lock");
        let active = watches.get_mut(watch_id).ok_or_else(|| WatcherError::WatchNotFound(watch_id.into()))?;
        let resolved = resolve_scope(&active.canon_root, paths)?;
        sync_os_dirs(
            &mut active.watcher,
            &mut active.os_dirs,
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
        let mut scope = active.scope.lock().expect("watch scope lock");
        scope.watched_dirs = resolved.watched_dirs;
        scope.watched_files = resolved.watched_files;
        Ok(())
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
    let to_remove: Vec<PathBuf> = os_dirs.difference(desired).cloned().collect();
    for old_dir in to_remove {
        unwatch(target, &old_dir)
            .map_err(|e| WatcherError::Notify(format!("{}: {e}", old_dir.display())))?;
        os_dirs.remove(&old_dir);
    }
    let to_add: Vec<PathBuf> = desired.difference(os_dirs).cloned().collect();
    for new_dir in to_add {
        watch(target, &new_dir)
            .map_err(|e| WatcherError::Notify(format!("{}: {e}", new_dir.display())))?;
        os_dirs.insert(new_dir);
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

fn resolve_scope(canon_root: &Path, paths: &[String]) -> Result<ResolvedScope, WatcherError> {
    let (mut watched_dirs, mut watched_files, mut os_dirs) = (HashSet::new(), HashSet::new(), HashSet::new());
    'paths: for raw in paths {
        let clean = parse_rel_path(raw)?;
        let rel_str = rel_to_slash(&clean);
        let mut prefix = canon_root.to_path_buf();
        let mut last_meta = None;
        for comp in clean.components() {
            prefix.push(comp);
            let meta = match std::fs::symlink_metadata(&prefix) {
                Ok(meta) => meta,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue 'paths,
                Err(e) => return Err(WatcherError::Io(e)),
            };
            if meta.file_type().is_symlink() {
                let target = std::fs::canonicalize(&prefix)
                    .map_err(|_| WatcherError::PathOutsideRoot(rel_str.clone()))?;
                if !target.starts_with(canon_root) {
                    return Err(WatcherError::PathOutsideRoot(rel_str));
                }
            }
            last_meta = Some(meta);
        }
        let candidate = prefix;
        let is_symlink = last_meta.as_ref().is_some_and(|m| m.file_type().is_symlink());
        let canon = match std::fs::canonicalize(&candidate) {
            Ok(canon) => canon,
            Err(_) if is_symlink => return Err(WatcherError::PathOutsideRoot(rel_str)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue 'paths,
            Err(e) => return Err(WatcherError::Io(e)),
        };
        if !canon.starts_with(canon_root) { return Err(WatcherError::PathOutsideRoot(rel_str)); }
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
    Ok(ResolvedScope { watched_dirs, watched_files, os_dirs })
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
        let rel_path = rel_to_slash(rel);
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
        if is_dir && !in_file && !in_dir && kind == FsWatchEventKind::Changed { continue; }
        let merged = merge_kind(pending.get(&rel_path).copied(), kind);
        pending.insert(rel_path, merged);
        if pending.len() > MAX_PENDING_WATCH_PATHS {
            pending.clear();
            *rescan = true;
            return;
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

fn run_debounce_loop(rx: mpsc::Receiver<WorkerMsg>, scope: Arc<StdMutex<WatchScope>>, streams: StreamHub, stream_name: String, debounce: Duration) {
    let (mut pending, mut rescan, mut deadline) = (BTreeMap::new(), false, None::<Instant>);
    loop {
        let msg = match deadline {
            None => match rx.recv() { Ok(m) => m, Err(_) => break },
            Some(dl) => match rx.recv_timeout(dl.saturating_duration_since(Instant::now())) {
                Ok(m) => m,
                Err(RecvTimeoutError::Timeout) => {
                    flush_pending(&streams, &stream_name, &mut pending, &mut rescan);
                    deadline = None;
                    continue;
                }
                Err(RecvTimeoutError::Disconnected) => break,
            },
        };
        match msg {
            WorkerMsg::Stop => break,
            WorkerMsg::Rescan => {
                pending.clear();
                rescan = true;
                deadline.get_or_insert_with(|| Instant::now() + debounce);
            }
            WorkerMsg::Event(ev) => {
                fold_event(ev, &scope.lock().expect("watch scope lock"), &mut pending, &mut rescan);
                if !pending.is_empty() || rescan {
                    deadline.get_or_insert_with(|| Instant::now() + debounce);
                }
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
        tokio::time::sleep(Duration::from_millis(60)).await;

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
    fn sync_os_dirs_updates_atomically_on_partial_watch_failure() {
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
        assert_eq!(unwatched, vec![old.clone()]);
        assert!(!os_dirs.contains(&old), "unwatched dir must be removed from os_dirs");
        assert!(os_dirs.contains(&keep), "retained dir must remain in os_dirs");
        assert!(!os_dirs.contains(&bad_new), "failed dir must not be inserted into os_dirs");
        // Every dir that succeeded in watch() must be present in os_dirs (in sync with OS watcher).
        for w in &watched {
            assert!(os_dirs.contains(w));
        }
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
        for u in &unwatched {
            assert!(!os_dirs.contains(u), "successfully unwatched dir must be removed from os_dirs");
        }
        assert!(watched.is_empty(), "watch must not run after unwatch fails");
        assert!(!os_dirs.contains(&new_dir));
    }
}

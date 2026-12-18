//! Session-scoped local PTY manager backed by `portable-pty` and `StreamHub`.
//!
//! Spawns `$SHELL -l` (fallback `/bin/sh`) inside a validated directory contained
//! within the project root, streams raw output bytes over `StreamHub`
//! (`terminal:<terminal_id>`), and cleanly terminates + reaps the child process
//! group on close, session archive, or shutdown.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use pt_bridge::TerminalInfo;
use thiserror::Error;

use crate::stream_hub::StreamHub;

pub const DEFAULT_PTY_COLS: u16 = 80;
pub const DEFAULT_PTY_ROWS: u16 = 24;
const READ_BUF_BYTES: usize = 16 * 1024;
const TERM_GRACE_PERIOD: Duration = Duration::from_millis(250);
const TERM_POLL_INTERVAL: Duration = Duration::from_millis(10);

#[derive(Debug, Error)]
pub enum PtyError {
    #[error("integrated terminal is not available over SSH yet ({0})")]
    UnsupportedRemote(String),
    #[error("terminal cwd escapes project root: {0}")]
    PathOutsideRoot(String),
    #[error("invalid terminal argument: {0}")]
    InvalidArgument(String),
    #[error("terminal not found: {0}")]
    NotFound(String),
    #[error("terminal is closed: {0}")]
    TerminalClosed(String),
    #[error("terminal I/O error: {0}")]
    Io(String),
}

struct PtySession {
    terminal_id: String,
    session_key: String,
    stream_name: String,
    cwd: String,
    created_seq: u64,
    size: StdMutex<(u16, u16)>,
    alive: Arc<AtomicBool>,
    terminating: AtomicBool,
    pid: Option<u32>,
    master: StdMutex<Option<Box<dyn MasterPty + Send>>>,
    writer: StdMutex<Option<Box<dyn Write + Send>>>,
    child: Arc<StdMutex<Box<dyn Child + Send + Sync>>>,
    streams: StreamHub,
}

impl PtySession {
    fn info(&self) -> TerminalInfo {
        let (cols, rows) = *self.size.lock().expect("pty size lock");
        TerminalInfo {
            terminal_id: self.terminal_id.clone(),
            stream_name: self.stream_name.clone(),
            cwd: self.cwd.clone(),
            cols,
            rows,
            alive: self.alive.load(Ordering::SeqCst),
        }
    }

    fn write(&self, data: &[u8]) -> Result<(), PtyError> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err(PtyError::TerminalClosed(self.terminal_id.clone()));
        }
        let mut guard = self.writer.lock().expect("pty writer lock");
        let writer = guard
            .as_mut()
            .ok_or_else(|| PtyError::TerminalClosed(self.terminal_id.clone()))?;
        writer
            .write_all(data)
            .and_then(|()| writer.flush())
            .map_err(|err| PtyError::Io(format!("write failed: {err}")))
    }

    fn resize(&self, cols: u16, rows: u16) -> Result<(), PtyError> {
        if cols == 0 || rows == 0 {
            return Err(PtyError::InvalidArgument("cols and rows must be > 0".into()));
        }
        if !self.alive.load(Ordering::SeqCst) {
            return Err(PtyError::TerminalClosed(self.terminal_id.clone()));
        }
        let guard = self.master.lock().expect("pty master lock");
        let master = guard
            .as_ref()
            .ok_or_else(|| PtyError::TerminalClosed(self.terminal_id.clone()))?;
        master
            .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
            .map_err(|err| PtyError::Io(format!("resize failed: {err}")))?;
        *self.size.lock().expect("pty size lock") = (cols, rows);
        Ok(())
    }

    fn terminate(&self, reason: &str) {
        if self.terminating.swap(true, Ordering::SeqCst) {
            return;
        }
        self.alive.store(false, Ordering::SeqCst);
        self.streams.close(&self.stream_name, Some(reason.to_string()));

        let pgid = self
            .master
            .lock()
            .expect("pty master lock")
            .as_ref()
            .and_then(|m| m.process_group_leader());

        #[cfg(unix)]
        signal_process_tree(self.pid, pgid, libc::SIGTERM);

        // Close writer & master FD so the PTY receives HUP and the reader thread unblocks.
        let _ = self.writer.lock().expect("pty writer lock").take();
        let _ = self.master.lock().expect("pty master lock").take();

        let mut child = self.child.lock().expect("pty child lock");
        let deadline = Instant::now() + TERM_GRACE_PERIOD;
        loop {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            if Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(TERM_POLL_INTERVAL);
        }

        #[cfg(unix)]
        signal_process_tree(self.pid, pgid, libc::SIGKILL);
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[cfg(unix)]
fn signal_process_tree(pid: Option<u32>, pgid: Option<libc::pid_t>, sig: libc::c_int) {
    if let Some(raw_pid) = pid.and_then(|p| libc::pid_t::try_from(p).ok()) {
        if raw_pid > 1 {
            unsafe {
                libc::kill(-raw_pid, sig);
                libc::kill(raw_pid, sig);
            }
        }
    }
    if let Some(raw_pgid) = pgid {
        if raw_pgid > 1 && pid.and_then(|p| libc::pid_t::try_from(p).ok()) != Some(raw_pgid) {
            unsafe {
                libc::kill(-raw_pgid, sig);
            }
        }
    }
}

#[derive(Default)]
struct PtyState {
    next_seq: u64,
    terminals: HashMap<String, Arc<PtySession>>,
}

/// Manages session-scoped local PTYs and streams their output over [`StreamHub`].
pub struct PtyManager {
    streams: StreamHub,
    state: StdMutex<PtyState>,
    env_overrides: StdMutex<Vec<(String, String)>>,
}

impl PtyManager {
    pub fn new(streams: StreamHub) -> Self {
        Self {
            streams,
            state: StdMutex::new(PtyState::default()),
            env_overrides: StdMutex::new(Vec::new()),
        }
    }

    /// Override environment variables for spawned PTYs (used by tests to isolate HOME/XDG_*).
    pub fn set_env_overrides(&self, overrides: Vec<(String, String)>) {
        *self.env_overrides.lock().expect("pty env lock") = overrides;
    }

    pub fn create(
        &self,
        session_key: &str,
        project_root: &Path,
        cwd: Option<&str>,
        cols: Option<u16>,
        rows: Option<u16>,
    ) -> Result<TerminalInfo, PtyError> {
        let (cols, rows) = (cols.unwrap_or(DEFAULT_PTY_COLS), rows.unwrap_or(DEFAULT_PTY_ROWS));
        if cols == 0 || rows == 0 {
            return Err(PtyError::InvalidArgument("cols and rows must be > 0".into()));
        }

        let resolved_cwd = resolve_contained_cwd(project_root, cwd)?;
        let env_overrides = self.env_overrides.lock().expect("pty env lock").clone();
        let shell = resolve_shell(&env_overrides);
        let pair = native_pty_system()
            .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
            .map_err(|err| PtyError::Io(format!("openpty failed: {err}")))?;

        let mut cmd = CommandBuilder::new(&shell);
        cmd.arg("-l");
        cmd.cwd(&resolved_cwd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        for (k, v) in &env_overrides {
            cmd.env(k, v);
        }

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|err| PtyError::Io(format!("spawn shell {shell:?} failed: {err}")))?;
        drop(pair.slave);

        let pid = child.process_id();
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|err| PtyError::Io(format!("clone pty reader failed: {err}")))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|err| PtyError::Io(format!("take pty writer failed: {err}")))?;

        let terminal_id = format!("term-{}", uuid::Uuid::new_v4());
        let stream_name = format!("terminal:{terminal_id}");
        let alive = Arc::new(AtomicBool::new(true));
        let child_arc: Arc<StdMutex<Box<dyn Child + Send + Sync>>> = Arc::new(StdMutex::new(child));

        let session = {
            let mut state = self.state.lock().expect("pty state lock");
            state.next_seq += 1;
            let entry = Arc::new(PtySession {
                terminal_id: terminal_id.clone(),
                session_key: session_key.to_string(),
                stream_name: stream_name.clone(),
                cwd: resolved_cwd.to_string_lossy().into_owned(),
                created_seq: state.next_seq,
                size: StdMutex::new((cols, rows)),
                alive: Arc::clone(&alive),
                terminating: AtomicBool::new(false),
                pid,
                master: StdMutex::new(Some(pair.master)),
                writer: StdMutex::new(Some(writer)),
                child: Arc::clone(&child_arc),
                streams: self.streams.clone(),
            });
            state.terminals.insert(terminal_id.clone(), Arc::clone(&entry));
            entry
        };

        let (streams_r, stream_r, alive_r, child_r) = (
            self.streams.clone(),
            stream_name,
            Arc::clone(&alive),
            Arc::clone(&child_arc),
        );
        let thread_name = format!("pty-read-{}", &terminal_id[..terminal_id.len().min(13)]);
        let _ = std::thread::Builder::new().name(thread_name).spawn(move || {
            let mut buf = vec![0u8; READ_BUF_BYTES];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                streams_r.push_bytes(&stream_r, &buf[..n]);
            }
            alive_r.store(false, Ordering::SeqCst);
            streams_r.close(&stream_r, Some("eof".to_string()));
            if let Ok(mut c) = child_r.try_lock() {
                let _ = c.try_wait();
            }
        });

        Ok(session.info())
    }

    pub fn write(&self, terminal_id: &str, data: &[u8]) -> Result<(), PtyError> {
        self.get(terminal_id)?.write(data)
    }

    pub fn resize(&self, terminal_id: &str, cols: u16, rows: u16) -> Result<(), PtyError> {
        self.get(terminal_id)?.resize(cols, rows)
    }

    pub fn close(&self, terminal_id: &str) -> Result<(), PtyError> {
        let session = self
            .state
            .lock()
            .expect("pty state lock")
            .terminals
            .remove(terminal_id)
            .ok_or_else(|| PtyError::NotFound(terminal_id.to_string()))?;
        session.terminate("closed");
        Ok(())
    }

    pub fn list(&self, session_key: &str) -> Vec<TerminalInfo> {
        let mut sessions: Vec<Arc<PtySession>> = self
            .state
            .lock()
            .expect("pty state lock")
            .terminals
            .values()
            .filter(|s| s.session_key == session_key)
            .cloned()
            .collect();
        sessions.sort_by_key(|s| s.created_seq);
        sessions.into_iter().map(|s| s.info()).collect()
    }

    pub fn close_for_session(&self, session_key: &str) -> usize {
        let to_close: Vec<Arc<PtySession>> = {
            let mut state = self.state.lock().expect("pty state lock");
            let ids: Vec<String> = state
                .terminals
                .iter()
                .filter(|(_, s)| s.session_key == session_key)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter().filter_map(|id| state.terminals.remove(&id)).collect()
        };
        let count = to_close.len();
        for session in to_close {
            session.terminate("session_archived");
        }
        count
    }

    pub fn close_all(&self) -> usize {
        let to_close: Vec<Arc<PtySession>> = {
            let mut state = self.state.lock().expect("pty state lock");
            state.terminals.drain().map(|(_, s)| s).collect()
        };
        let count = to_close.len();
        for session in to_close {
            session.terminate("app_exit");
        }
        count
    }

    pub fn pid(&self, terminal_id: &str) -> Option<u32> {
        self.state
            .lock()
            .expect("pty state lock")
            .terminals
            .get(terminal_id)
            .and_then(|s| s.pid)
    }

    fn get(&self, terminal_id: &str) -> Result<Arc<PtySession>, PtyError> {
        self.state
            .lock()
            .expect("pty state lock")
            .terminals
            .get(terminal_id)
            .cloned()
            .ok_or_else(|| PtyError::NotFound(terminal_id.to_string()))
    }
}

impl Drop for PtyManager {
    fn drop(&mut self) {
        self.close_all();
    }
}

fn resolve_shell(env_overrides: &[(String, String)]) -> String {
    if let Some((_, shell)) = env_overrides.iter().rev().find(|(k, _)| k == "SHELL") {
        let trimmed = shell.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_file() {
            return trimmed.to_string();
        }
    }
    if let Ok(shell) = std::env::var("SHELL") {
        let trimmed = shell.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_file() {
            return trimmed.to_string();
        }
    }
    "/bin/sh".to_string()
}

pub(crate) fn resolve_contained_cwd(
    project_root: &Path,
    cwd: Option<&str>,
) -> Result<PathBuf, PtyError> {
    let canon_root = std::fs::canonicalize(project_root)
        .map_err(|err| PtyError::InvalidArgument(format!("invalid project root: {err}")))?;
    if !canon_root.is_dir() {
        return Err(PtyError::InvalidArgument(format!(
            "project root is not a directory: {}",
            canon_root.display()
        )));
    }
    let Some(raw) = cwd.map(str::trim).filter(|s| !s.is_empty() && *s != ".") else {
        return Ok(canon_root);
    };
    if raw.contains('\0') {
        return Err(PtyError::InvalidArgument("cwd contains NUL byte".into()));
    }
    let requested = Path::new(raw);
    if requested.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(PtyError::PathOutsideRoot(raw.to_string()));
    }
    let candidate = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        canon_root.join(requested)
    };
    let canon_cwd = std::fs::canonicalize(&candidate)
        .map_err(|err| PtyError::InvalidArgument(format!("cwd not found ({raw}): {err}")))?;
    if !canon_cwd.starts_with(&canon_root) {
        return Err(PtyError::PathOutsideRoot(raw.to_string()));
    }
    if !canon_cwd.is_dir() {
        return Err(PtyError::InvalidArgument(format!("cwd is not a directory: {raw}")));
    }
    Ok(canon_cwd)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
    use pt_bridge::StreamFrame;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pt-pty-{label}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join(".workspaces/alpha")).expect("create temp dir");
        dir
    }

    fn isolated_env(home: &Path) -> Vec<(String, String)> {
        let s = home.to_string_lossy().into_owned();
        vec![
            ("SHELL".into(), "/bin/sh".into()),
            ("HOME".into(), s.clone()),
            ("XDG_CONFIG_HOME".into(), format!("{s}/.config")),
            ("XDG_DATA_HOME".into(), format!("{s}/.local/share")),
            ("XDG_STATE_HOME".into(), format!("{s}/.local/state")),
            ("XDG_CACHE_HOME".into(), format!("{s}/.cache")),
            ("ZDOTDIR".into(), s),
        ]
    }

    #[cfg(unix)]
    fn is_pid_alive(pid: u32) -> bool {
        let Ok(raw) = libc::pid_t::try_from(pid) else { return false };
        let rc = unsafe { libc::kill(raw, 0) };
        rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }

    async fn read_until(sub: &mut crate::stream_hub::StreamSubscription, needle: &str) -> String {
        let mut out = String::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(rem, sub.recv()).await {
                Ok(Some(StreamFrame::Bytes { data_base64, .. })) => {
                    out.push_str(&String::from_utf8_lossy(&BASE64.decode(data_base64).unwrap()));
                    if out.contains(needle) {
                        return out;
                    }
                }
                Ok(Some(StreamFrame::Closed { .. })) | Ok(None) | Err(_) => break,
                Ok(Some(_)) => {}
            }
        }
        panic!("timed out waiting for {needle:?}; collected:\n{out}");
    }

    #[tokio::test]
    async fn echo_round_trip_and_stty_resize_over_stream_hub() {
        let (root, home) = (temp_dir("echo"), temp_dir("echo-home"));
        let hub = StreamHub::new();
        let mgr = PtyManager::new(hub.clone());
        mgr.set_env_overrides(isolated_env(&home));

        let info = mgr
            .create("local:sess-1", &root, Some(".workspaces/alpha"), Some(80), Some(24))
            .expect("create pty");
        assert!(info.alive && info.stream_name.starts_with("terminal:") && info.cwd.ends_with(".workspaces/alpha"));

        let mut sub = hub.subscribe(info.stream_name.clone());
        mgr.write(&info.terminal_id, b"printf '%s%s\\n' '__PT_' 'HELLO_T1__'\r").expect("write");
        assert!(read_until(&mut sub, "__PT_HELLO_T1__").await.contains("__PT_HELLO_T1__"));

        mgr.resize(&info.terminal_id, 100, 35).expect("resize");
        let listed = mgr.list("local:sess-1");
        assert_eq!(listed.len(), 1);
        assert_eq!((listed[0].cols, listed[0].rows), (100, 35));

        mgr.write(&info.terminal_id, b"stty size\r").expect("stty");
        assert!(read_until(&mut sub, "35 100").await.contains("35 100"));

        mgr.close(&info.terminal_id).expect("close");
        assert!(mgr.list("local:sess-1").is_empty());
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[tokio::test]
    async fn close_for_session_and_close_all_leave_zero_orphan_pids() {
        let (root, home) = (temp_dir("teardown"), temp_dir("teardown-home"));
        let hub = StreamHub::new();
        let mgr = PtyManager::new(hub.clone());
        mgr.set_env_overrides(isolated_env(&home));

        let t1 = mgr.create("local:sess-a", &root, None, None, None).expect("t1");
        let t2 = mgr.create("local:sess-b", &root, None, None, None).expect("t2");
        let (pid1, pid2) = (mgr.pid(&t1.terminal_id).unwrap(), mgr.pid(&t2.terminal_id).unwrap());
        let mut sub1 = hub.subscribe(t1.stream_name.clone());
        #[cfg(unix)]
        assert!(is_pid_alive(pid1) && is_pid_alive(pid2));

        assert_eq!(mgr.close_for_session("local:sess-a"), 1);
        assert!(mgr.list("local:sess-a").is_empty() && mgr.list("local:sess-b").len() == 1);

        let mut saw_closed = false;
        while let Ok(Some(f)) = tokio::time::timeout(Duration::from_secs(2), sub1.recv()).await {
            if matches!(f, StreamFrame::Closed { .. }) {
                saw_closed = true;
                break;
            }
        }
        assert!(saw_closed, "expected StreamFrame::Closed");
        #[cfg(unix)]
        assert!(!is_pid_alive(pid1) && is_pid_alive(pid2));

        assert_eq!(mgr.close_all(), 1);
        assert!(mgr.list("local:sess-b").is_empty());
        #[cfg(unix)]
        assert!(!is_pid_alive(pid2));
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn cwd_containment_rejects_parent_escape_and_outside_symlink() {
        let (root, outside) = (temp_dir("cwd-root"), temp_dir("cwd-out"));
        assert!(matches!(resolve_contained_cwd(&root, Some("../etc")), Err(PtyError::PathOutsideRoot(_))));
        assert!(matches!(resolve_contained_cwd(&root, outside.to_str()), Err(PtyError::PathOutsideRoot(_))));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root.join("esc")).unwrap();
            assert!(matches!(resolve_contained_cwd(&root, Some("esc")), Err(PtyError::PathOutsideRoot(_))));
        }
        assert!(resolve_contained_cwd(&root, Some(".workspaces/alpha")).unwrap().ends_with(".workspaces/alpha"));
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }
}

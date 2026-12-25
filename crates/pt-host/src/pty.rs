//! Session-scoped local PTY manager backed by `portable-pty` and `StreamHub`.
//!
//! Spawns `$SHELL -l` (fallback `/bin/sh`) inside a validated directory contained
//! within the project root, streams raw output bytes over `StreamHub`
//! (`terminal:<terminal_id>`), and cleanly terminates + reaps the child process
//! group on close, session archive, or shutdown.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use portable_pty::{native_pty_system, Child, CommandBuilder, ExitStatus, MasterPty, PtySize};
use pt_bridge::{TerminalAttachResponse, TerminalInfo};
use thiserror::Error;

use crate::stream_hub::{StreamHub, StreamSubscription};

pub const DEFAULT_PTY_COLS: u16 = 80;
pub const DEFAULT_PTY_ROWS: u16 = 24;
pub const DEFAULT_SCROLLBACK_BYTES: usize = 256 * 1024;
pub const COALESCE_MAX_BYTES: usize = 32 * 1024;
pub const COALESCE_FLUSH_INTERVAL: Duration = Duration::from_millis(2);
const READ_BUF_BYTES: usize = 16 * 1024;
const COALESCE_CHANNEL_CAPACITY: usize = 64;
const HUP_GRACE_PERIOD: Duration = Duration::from_millis(150);
const TERM_GRACE_PERIOD: Duration = Duration::from_millis(150);
const KILL_REAP_GRACE_PERIOD: Duration = Duration::from_millis(200);
const TERM_POLL_INTERVAL: Duration = Duration::from_millis(10);

#[derive(Debug, Error)]
pub enum PtyError {
    #[error("integrated terminal is not available over SSH yet ({0})")]
    UnsupportedRemote(String),
    #[error("session is archived: {0}")]
    SessionArchived(String),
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

struct ChildHandle {
    child: Box<dyn Child + Send + Sync>,
    reaped: bool,
    exit_status: Option<ExitStatus>,
}

/// Own the child until the reader thread and terminal registration are live.
struct StartupGuard(Option<Arc<StdMutex<ChildHandle>>>);

impl Drop for StartupGuard {
    fn drop(&mut self) {
        if let Some(child) = self.0.take() {
            let mut handle = child.lock().expect("pty child lock");
            if !handle.reaped {
                #[cfg(unix)]
                if let Some(pid) = handle.child.process_id().and_then(|id| i32::try_from(id).ok()) {
                    signal_shell_and_fg(Some(pid), None, libc::SIGKILL);
                }
                let _ = handle.child.kill();
                handle.exit_status = handle.child.wait().ok();
                handle.reaped = true;
            }
        }
    }
}

pub struct ScrollbackRing {
    cap: usize,
    buf: VecDeque<u8>,
    last_seq: u64,
    wrapped: bool,
}

impl ScrollbackRing {
    pub fn new(cap: usize) -> Self {
        Self {
            cap,
            buf: VecDeque::with_capacity(cap.min(16 * 1024)),
            last_seq: 0,
            wrapped: false,
        }
    }

    pub fn push(&mut self, data: &[u8], seq: u64) {
        self.last_seq = self.last_seq.max(seq);
        if self.cap == 0 || data.is_empty() {
            return;
        }
        if data.len() >= self.cap {
            if data.len() > self.cap || !self.buf.is_empty() {
                self.wrapped = true;
            }
            self.buf.clear();
            self.buf.extend(&data[data.len() - self.cap..]);
            return;
        }
        let excess = (self.buf.len() + data.len()).saturating_sub(self.cap);
        if excess > 0 {
            self.buf.drain(..excess);
            self.wrapped = true;
        }
        self.buf.extend(data);
    }

    pub fn reset_with_snapshot(&mut self, data: &[u8], seq: u64) {
        self.buf.clear();
        self.wrapped = false;
        self.last_seq = seq;
        self.push(data, seq);
    }

    pub fn snapshot(&self) -> (Vec<u8>, u64) {
        let (a, b) = self.buf.as_slices();
        let mut out = Vec::with_capacity(a.len() + b.len());
        out.extend_from_slice(a);
        out.extend_from_slice(b);
        if self.wrapped {
            let skip = out
                .iter()
                .take(3)
                .take_while(|&&byte| (byte & 0xC0) == 0x80)
                .count();
            if skip > 0 {
                out.drain(..skip);
            }
        }
        (out, self.last_seq)
    }
}

fn run_output_coalescer<F>(
    rx: mpsc::Receiver<Vec<u8>>,
    max_bytes: usize,
    flush_interval: Duration,
    mut emit: F,
) where
    F: FnMut(&[u8]),
{
    let max_bytes = max_bytes.max(1);
    let mut pending = Vec::with_capacity(max_bytes);
    let mut deadline: Option<Instant> = None;

    loop {
        let recv_res = if let Some(dl) = deadline {
            let rem = dl.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                if !pending.is_empty() {
                    emit(&pending);
                    pending.clear();
                }
                deadline = None;
                continue;
            }
            rx.recv_timeout(rem)
        } else {
            rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
        };

        match recv_res {
            Ok(chunk) => {
                if chunk.is_empty() {
                    continue;
                }
                if pending.is_empty() {
                    deadline = Some(Instant::now() + flush_interval);
                }
                let mut slice = chunk.as_slice();
                while !slice.is_empty() {
                    let space = max_bytes.saturating_sub(pending.len());
                    let take = slice.len().min(space);
                    pending.extend_from_slice(&slice[..take]);
                    slice = &slice[take..];
                    if pending.len() >= max_bytes {
                        emit(&pending);
                        pending.clear();
                        deadline = if slice.is_empty() {
                            None
                        } else {
                            Some(Instant::now() + flush_interval)
                        };
                    }
                }
            }
            Err(RecvTimeoutError::Timeout) => {
                if !pending.is_empty() {
                    emit(&pending);
                    pending.clear();
                }
                deadline = None;
            }
            Err(RecvTimeoutError::Disconnected) => {
                if !pending.is_empty() {
                    emit(&pending);
                    pending.clear();
                }
                break;
            }
        }
    }
}

struct PtySession {
    terminal_id: String,
    session_key: String,
    stream_name: String,
    cwd: String,
    created_seq: u64,
    size: StdMutex<(u16, u16)>,
    alive: Arc<AtomicBool>,
    terminating: Arc<AtomicBool>,
    pid: Option<u32>,
    master: StdMutex<Option<Box<dyn MasterPty + Send>>>,
    writer: StdMutex<Option<Box<dyn Write + Send>>>,
    child: Arc<StdMutex<ChildHandle>>,
    scrollback: Arc<StdMutex<ScrollbackRing>>,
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

    fn attach(&self) -> TerminalAttachResponse {
        let (bytes, scrollback_seq) = self
            .scrollback
            .lock()
            .expect("pty scrollback lock")
            .snapshot();
        TerminalAttachResponse {
            terminal: self.info(),
            scrollback_base64: BASE64.encode(&bytes),
            scrollback_seq,
        }
    }

    fn write(&self, data: &[u8]) -> Result<(), PtyError> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err(PtyError::TerminalClosed(self.terminal_id.clone()));
        }
        let mut guard = self.writer.lock().expect("pty writer lock");
        if !self.alive.load(Ordering::SeqCst) {
            return Err(PtyError::TerminalClosed(self.terminal_id.clone()));
        }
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

    fn try_reap_nonblocking(&self) -> bool {
        let Ok(mut handle) = self.child.try_lock() else {
            return false;
        };
        if handle.reaped {
            return true;
        }
        if let Ok(Some(status)) = handle.child.try_wait() {
            handle.reaped = true;
            handle.exit_status = Some(status);
            return true;
        }
        false
    }

    fn terminate(&self, reason: &str) {
        if self.terminating.swap(true, Ordering::SeqCst) {
            return;
        }
        self.alive.store(false, Ordering::SeqCst);
        self.streams.close(&self.stream_name, Some(reason.to_string()));

        #[cfg(unix)]
        let pgid = self
            .master
            .lock()
            .expect("pty master lock")
            .as_ref()
            .and_then(|m| m.process_group_leader());

        #[cfg(unix)]
        let shell_pid = self
            .pid
            .and_then(|p| libc::pid_t::try_from(p).ok())
            .filter(|&p| p > 1);

        self.escalate_and_reap(
            #[cfg(unix)]
            shell_pid,
            #[cfg(unix)]
            pgid,
        );

        // Reclaim and drop the writer/master only after the child and session members have exited
        // so a blocked `write()` on the PTY cannot deadlock shutdown escalation.
        let _ = self.writer.lock().expect("pty writer lock").take();
        let _ = self.master.lock().expect("pty master lock").take();
    }

    fn escalate_and_reap(
        &self,
        #[cfg(unix)] shell_pid: Option<libc::pid_t>,
        #[cfg(unix)] pgid: Option<libc::pid_t>,
    ) {
        let mut reaped = self.try_reap_nonblocking();

        // Phase 1: SIGHUP shell & foreground pgid (if not yet reaped), drop master FD
        // (and writer FD only if not currently held by a blocked write), and give the
        // shell a brief grace period to hang up its jobs cleanly.
        #[cfg(unix)]
        if !reaped {
            signal_shell_and_fg(shell_pid, pgid, libc::SIGHUP);
        }

        if let Ok(mut guard) = self.writer.try_lock() {
            let _ = guard.take();
        }
        let _ = self.master.lock().expect("pty master lock").take();

        let hup_deadline = Instant::now() + HUP_GRACE_PERIOD;
        loop {
            if !reaped {
                reaped = self.try_reap_nonblocking();
            }
            #[cfg(unix)]
            let any_members = !session_member_pids(shell_pid, reaped).is_empty();
            #[cfg(not(unix))]
            let any_members = false;
            if reaped && !any_members {
                return;
            }
            if Instant::now() >= hup_deadline {
                break;
            }
            std::thread::sleep(TERM_POLL_INTERVAL);
        }

        // Phase 2: SIGTERM all remaining session members (and shell/pgid if still unreaped).
        #[cfg(unix)]
        {
            if !reaped {
                signal_shell_and_fg(shell_pid, pgid, libc::SIGTERM);
            }
            for member in session_member_pids(shell_pid, reaped) {
                unsafe {
                    libc::kill(member, libc::SIGTERM);
                }
            }
        }

        let term_deadline = Instant::now() + TERM_GRACE_PERIOD;
        loop {
            if !reaped {
                reaped = self.try_reap_nonblocking();
            }
            #[cfg(unix)]
            let any_members = !session_member_pids(shell_pid, reaped).is_empty();
            #[cfg(not(unix))]
            let any_members = false;
            if reaped && !any_members {
                return;
            }
            if Instant::now() >= term_deadline {
                break;
            }
            std::thread::sleep(TERM_POLL_INTERVAL);
        }

        // Phase 3: SIGKILL any stubborn survivors (e.g. `nohup` or `trap '' HUP TERM`).
        #[cfg(unix)]
        {
            if !reaped {
                signal_shell_and_fg(shell_pid, pgid, libc::SIGKILL);
            }
            for survivor in session_member_pids(shell_pid, reaped) {
                unsafe {
                    libc::kill(survivor, libc::SIGKILL);
                }
            }
        }

        {
            let mut handle = self.child.lock().expect("pty child lock");
            if !handle.reaped {
                let _ = handle.child.kill();
                let _ = handle.child.wait();
                handle.reaped = true;
            }
        }

        // Wait briefly for SIGKILLed reparented session members to be reaped by init/launchd.
        #[cfg(unix)]
        {
            let kill_deadline = Instant::now() + KILL_REAP_GRACE_PERIOD;
            while !session_member_pids(shell_pid, true).is_empty()
                && Instant::now() < kill_deadline
            {
                std::thread::sleep(TERM_POLL_INTERVAL);
            }
        }
    }
}

#[cfg(unix)]
fn signal_shell_and_fg(
    shell_pid: Option<libc::pid_t>,
    pgid: Option<libc::pid_t>,
    sig: libc::c_int,
) {
    if let Some(raw_pid) = shell_pid {
        if raw_pid > 1 {
            unsafe {
                libc::kill(-raw_pid, sig);
                libc::kill(raw_pid, sig);
            }
        }
    }
    if let Some(raw_pgid) = pgid {
        if raw_pgid > 1 && shell_pid != Some(raw_pgid) {
            unsafe {
                libc::kill(-raw_pgid, sig);
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn list_all_pids() -> Vec<libc::pid_t> {
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if count <= 0 {
        return Vec::new();
    }
    let capacity = (count as usize).saturating_add(128);
    let mut pids = vec![0 as libc::pid_t; capacity];
    let buf_bytes = (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
    let filled = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), buf_bytes) };
    if filled <= 0 {
        return Vec::new();
    }
    pids.truncate((filled as usize).min(pids.len()));
    pids
}

#[cfg(target_os = "linux")]
fn list_all_pids() -> Vec<libc::pid_t> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    entries
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().to_str()?.parse::<libc::pid_t>().ok())
        .filter(|&pid| pid > 1)
        .collect()
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn list_all_pids() -> Vec<libc::pid_t> {
    Vec::new()
}

/// Collects all live processes belonging to session `sid` (excluding our own process, and
/// excluding `sid` itself when `exclude_leader` is true to avoid signaling a recycled PID).
#[cfg(unix)]
fn session_member_pids(sid: Option<libc::pid_t>, exclude_leader: bool) -> Vec<libc::pid_t> {
    let Some(target_sid) = sid.filter(|&s| s > 1) else {
        return Vec::new();
    };
    let self_pid = unsafe { libc::getpid() };
    let mut members = Vec::new();
    for pid in list_all_pids() {
        if pid <= 1 || pid == self_pid {
            continue;
        }
        if exclude_leader && pid == target_sid {
            continue;
        }
        let p_sid = unsafe { libc::getsid(pid) };
        if p_sid == target_sid {
            members.push(pid);
        }
    }
    members
}

#[derive(Default)]
struct PtyState {
    next_seq: u64,
    terminals: HashMap<String, Arc<PtySession>>,
    archived_sessions: HashSet<String>,
}

/// Terminals captured synchronously when fencing a session for archive,
/// so potentially blocking process termination can run asynchronously without
/// touching terminals created after a concurrent restore/unarchive.
pub struct ArchivedPtyTerminals {
    sessions: Vec<Arc<PtySession>>,
}

impl ArchivedPtyTerminals {
    pub fn terminate(self) -> usize {
        let count = self.sessions.len();
        for session in self.sessions {
            session.terminate("session_archived");
        }
        count
    }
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
        let (info, _sub) =
            self.create_with_subscription(session_key, project_root, cwd, cols, rows)?;
        Ok(info)
    }

    /// Spawn a PTY and return a [`StreamSubscription`] registered before the reader thread
    /// starts so zero initial output bytes or early EOFs can be missed.
    pub fn create_with_subscription(
        &self,
        session_key: &str,
        project_root: &Path,
        cwd: Option<&str>,
        cols: Option<u16>,
        rows: Option<u16>,
    ) -> Result<(TerminalInfo, StreamSubscription), PtyError> {
        let (cols, rows) = (cols.unwrap_or(DEFAULT_PTY_COLS), rows.unwrap_or(DEFAULT_PTY_ROWS));
        if cols == 0 || rows == 0 {
            return Err(PtyError::InvalidArgument("cols and rows must be > 0".into()));
        }
        if self
            .state
            .lock()
            .expect("pty state lock")
            .archived_sessions
            .contains(session_key)
        {
            return Err(PtyError::SessionArchived(session_key.to_string()));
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

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|err| PtyError::Io(format!("clone pty reader failed: {err}")))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|err| PtyError::Io(format!("take pty writer failed: {err}")))?;

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|err| PtyError::Io(format!("spawn shell {shell:?} failed: {err}")))?;
        drop(pair.slave);

        let pid = child.process_id();
        let terminal_id = format!("term-{}", uuid::Uuid::new_v4());
        let stream_name = format!("terminal:{terminal_id}");
        let alive = Arc::new(AtomicBool::new(true));
        let terminating = Arc::new(AtomicBool::new(false));
        let child_arc: Arc<StdMutex<ChildHandle>> =
            Arc::new(StdMutex::new(ChildHandle { child, reaped: false, exit_status: None }));
        let scrollback = Arc::new(StdMutex::new(ScrollbackRing::new(DEFAULT_SCROLLBACK_BYTES)));

        let mut startup = StartupGuard(Some(Arc::clone(&child_arc)));
        let mut state = self.state.lock().expect("pty state lock");
        if state.archived_sessions.contains(session_key) {
            return Err(PtyError::SessionArchived(session_key.to_string()));
        }

        // Subscribe before spawning the coalescer/reader threads so every byte and EOF
        // frame from seq=1 onward is captured in order.
        let subscription = self.streams.subscribe(stream_name.clone());

        let (streams_r, stream_r, alive_r, terminating_r, child_r, scrollback_r) = (
            self.streams.clone(),
            stream_name.clone(),
            Arc::clone(&alive),
            Arc::clone(&terminating),
            Arc::clone(&child_arc),
            Arc::clone(&scrollback),
        );
        let short_id = &terminal_id[..terminal_id.len().min(13)];
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(COALESCE_CHANNEL_CAPACITY);
        let (streams_c, stream_c, scrollback_c, terminating_c) = (
            streams_r.clone(),
            stream_r.clone(),
            Arc::clone(&scrollback_r),
            Arc::clone(&terminating_r),
        );
        let coalescer_join = std::thread::Builder::new()
            .name(format!("pty-coal-{short_id}"))
            .spawn(move || {
                run_output_coalescer(rx, COALESCE_MAX_BYTES, COALESCE_FLUSH_INTERVAL, |chunk| {
                    let mut ring = scrollback_c.lock().expect("pty scrollback lock");
                    if let Some(stats) =
                        streams_c.push_terminal_bytes(&stream_c, chunk, &terminating_c)
                    {
                        ring.push(chunk, stats.seq);
                    }
                });
            })
            .map_err(|err| PtyError::Io(format!("spawn pty coalescer failed: {err}")))?;

        let thread_name = format!("pty-read-{short_id}");
        std::thread::Builder::new().name(thread_name).spawn(move || {
            let mut buf = vec![0u8; READ_BUF_BYTES];
            let mut tx = Some(tx);
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if let Some(sender) = tx.as_ref() {
                    if sender.send(buf[..n].to_vec()).is_err() {
                        tx = None;
                        let mut ring = scrollback_r.lock().expect("pty scrollback lock");
                        if let Some(stats) =
                            streams_r.push_terminal_bytes(&stream_r, &buf[..n], &terminating_r)
                        {
                            ring.push(&buf[..n], stats.seq);
                        }
                    }
                } else {
                    let mut ring = scrollback_r.lock().expect("pty scrollback lock");
                    if let Some(stats) =
                        streams_r.push_terminal_bytes(&stream_r, &buf[..n], &terminating_r)
                    {
                        ring.push(&buf[..n], stats.seq);
                    }
                }
            }
            drop(tx);
            let _ = coalescer_join.join();
            alive_r.store(false, Ordering::SeqCst);
            let close_reason = if !terminating_r.load(Ordering::SeqCst) {
                let mut handle = child_r.lock().expect("pty child lock");
                if !handle.reaped {
                    handle.exit_status = handle.child.wait().ok();
                    handle.reaped = true;
                }
                match handle.exit_status.as_ref() {
                    Some(st) if st.success() => "eof".to_string(),
                    Some(st) => {
                        if let Some(sig) = st.signal() {
                            format!("signal:{sig}")
                        } else {
                            format!("exit:{}", st.exit_code())
                        }
                    }
                    None => "eof".to_string(),
                }
            } else {
                "eof".to_string()
            };
            streams_r.terminal_eof(&stream_r, close_reason, &terminating_r);
        }).map_err(|err| PtyError::Io(format!("spawn pty reader failed: {err}")))?;

        let session = Arc::new(PtySession {
            terminal_id: terminal_id.clone(),
            session_key: session_key.to_string(),
            stream_name: stream_name.clone(),
            cwd: resolved_cwd.to_string_lossy().into_owned(),
            created_seq: state.next_seq + 1,
            size: StdMutex::new((cols, rows)),
            alive: Arc::clone(&alive),
            terminating: Arc::clone(&terminating),
            pid,
            master: StdMutex::new(Some(pair.master)),
            writer: StdMutex::new(Some(writer)),
            child: Arc::clone(&child_arc),
            scrollback: Arc::clone(&scrollback),
            streams: self.streams.clone(),
        });
        state.next_seq += 1;
        state.terminals.insert(terminal_id, Arc::clone(&session));
        startup.0 = None;
        Ok((session.info(), subscription))
    }

    pub fn attach(&self, terminal_id: &str) -> Result<TerminalAttachResponse, PtyError> {
        Ok(self.get(terminal_id)?.attach())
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

    pub fn fence_archive_session(&self, session_key: &str) -> ArchivedPtyTerminals {
        let mut state = self.state.lock().expect("pty state lock");
        state.archived_sessions.insert(session_key.to_string());
        let ids: Vec<String> = state
            .terminals
            .iter()
            .filter(|(_, s)| s.session_key == session_key)
            .map(|(id, _)| id.clone())
            .collect();
        let sessions = ids
            .into_iter()
            .filter_map(|id| state.terminals.remove(&id))
            .collect();
        ArchivedPtyTerminals { sessions }
    }

    pub fn archive_session(&self, session_key: &str) -> usize {
        self.fence_archive_session(session_key).terminate()
    }

    pub fn unarchive_session(&self, session_key: &str) {
        self.state
            .lock()
            .expect("pty state lock")
            .archived_sessions
            .remove(session_key);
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

    #[cfg(unix)]
    fn assert_pid_esrch(pid: u32, label: &str) {
        let raw = libc::pid_t::try_from(pid).expect("valid pid_t");
        let rc = unsafe { libc::kill(raw, 0) };
        let err = std::io::Error::last_os_error().raw_os_error();
        assert!(
            rc == -1 && err == Some(libc::ESRCH),
            "{label} pid {pid} still alive: rc={rc}, err={err:?}"
        );
    }

    #[cfg(unix)]
    async fn wait_for_pid_esrch(pid: u32, label: &str) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while is_pid_alive(pid) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_pid_esrch(pid, label);
    }

    async fn wait_for_pidfile(path: &Path) -> u32 {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            if let Ok(contents) = std::fs::read_to_string(path) {
                if let Some(line) = contents.lines().next() {
                    if let Ok(pid) = line.trim().parse::<u32>() {
                        if pid > 1 {
                            return pid;
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("timed out waiting for pidfile {}", path.display());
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

    #[cfg(unix)]
    #[tokio::test]
    async fn close_terminates_background_jobs_including_trapped_hup_and_term() {
        let (root, home) = (temp_dir("bg-jobs"), temp_dir("bg-jobs-home"));
        let hub = StreamHub::new();
        let mgr = PtyManager::new(hub.clone());
        mgr.set_env_overrides(isolated_env(&home));

        // Case 1: standard background job (`sleep 60 &`).
        let pidfile1 = root.join("bg1.pid");
        let t1 = mgr.create("local:bg-1", &root, None, None, None).expect("t1");
        let shell_pid1 = mgr.pid(&t1.terminal_id).expect("shell pid 1");
        let mut sub1 = hub.subscribe(t1.stream_name.clone());
        mgr.write(
            &t1.terminal_id,
            b"sleep 60 & echo $! > bg1.pid.tmp && mv bg1.pid.tmp bg1.pid && printf '%s%s\\n' '__BG1_' 'READY__'\r",
        )
        .expect("write bg1");
        read_until(&mut sub1, "__BG1_READY__").await;
        let bg_pid1 = wait_for_pidfile(&pidfile1).await;
        assert!(is_pid_alive(shell_pid1) && is_pid_alive(bg_pid1));

        mgr.close(&t1.terminal_id).expect("close t1");
        wait_for_pid_esrch(shell_pid1, "shell1").await;
        wait_for_pid_esrch(bg_pid1, "bg1").await;

        // Case 2: shell and background job both ignore SIGHUP and SIGTERM.
        let pidfile2 = root.join("bg2.pid");
        let t2 = mgr.create("local:bg-2", &root, None, None, None).expect("t2");
        let shell_pid2 = mgr.pid(&t2.terminal_id).expect("shell pid 2");
        let mut sub2 = hub.subscribe(t2.stream_name.clone());
        mgr.write(
            &t2.terminal_id,
            b"trap '' HUP TERM; sleep 60 & echo $! > bg2.pid.tmp && mv bg2.pid.tmp bg2.pid && printf '%s%s\\n' '__BG2_' 'READY__'\r",
        )
        .expect("write bg2");
        read_until(&mut sub2, "__BG2_READY__").await;
        let bg_pid2 = wait_for_pidfile(&pidfile2).await;
        assert!(is_pid_alive(shell_pid2) && is_pid_alive(bg_pid2));

        mgr.close(&t2.terminal_id).expect("close t2");
        wait_for_pid_esrch(shell_pid2, "shell2").await;
        wait_for_pid_esrch(bg_pid2, "bg2").await;

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[tokio::test]
    async fn archive_session_blocks_create_until_unarchived() {
        let (root, home) = (temp_dir("arch-block"), temp_dir("arch-block-home"));
        let hub = StreamHub::new();
        let mgr = PtyManager::new(hub);
        mgr.set_env_overrides(isolated_env(&home));

        let t1 = mgr.create("local:sess-arch", &root, None, None, None).expect("t1");
        let pid1 = mgr.pid(&t1.terminal_id).expect("pid1");
        assert_eq!(mgr.archive_session("local:sess-arch"), 1);
        assert!(mgr.list("local:sess-arch").is_empty());
        #[cfg(unix)]
        assert_pid_esrch(pid1, "archived shell");

        let err = mgr
            .create("local:sess-arch", &root, None, None, None)
            .expect_err("create on archived session must fail");
        assert!(matches!(err, PtyError::SessionArchived(_)));
        assert!(mgr.list("local:sess-arch").is_empty());

        mgr.unarchive_session("local:sess-arch");
        let t2 = mgr
            .create("local:sess-arch", &root, None, None, None)
            .expect("create after unarchive");
        assert_eq!(mgr.list("local:sess-arch").len(), 1);
        mgr.close(&t2.terminal_id).expect("close t2");

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn natural_exit_reaps_child_on_eof_before_close() {
        let (root, home) = (temp_dir("reap-eof"), temp_dir("reap-eof-home"));
        let hub = StreamHub::new();
        let mgr = PtyManager::new(hub.clone());
        mgr.set_env_overrides(isolated_env(&home));

        let info = mgr.create("local:reap-1", &root, None, None, None).expect("create");
        let pid = mgr.pid(&info.terminal_id).expect("pid");
        let mut sub = hub.subscribe(info.stream_name.clone());

        mgr.write(&info.terminal_id, b"exit 0\r").expect("write exit");
        let mut saw_eof = false;
        while let Ok(Some(f)) = tokio::time::timeout(Duration::from_secs(3), sub.recv()).await {
            if matches!(f, StreamFrame::Closed { .. }) {
                saw_eof = true;
                break;
            }
        }
        assert!(saw_eof, "expected StreamFrame::Closed on natural exit");

        // Reader thread should reap the exited child without waiting for `close()`.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while is_pid_alive(pid) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_pid_esrch(pid, "naturally exited shell");

        let mut late = hub.subscribe(&info.stream_name);
        let frame = tokio::time::timeout(Duration::from_secs(1), late.recv()).await.unwrap();
        assert!(matches!(frame, Some(StreamFrame::Closed { reason: Some(r), .. }) if r == "eof"));
        assert!(late.recv().await.is_none());
        mgr.close(&info.terminal_id).expect("close after natural exit");
        let _fresh = hub.subscribe(&info.stream_name);
        assert_eq!(hub.subscriber_count(&info.stream_name), 1);
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn output_coalescer_batches_bursts_and_flushes_on_interval_and_eof() {
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(128);
        let (out_tx, out_rx) = mpsc::channel::<Vec<u8>>();
        let handle = std::thread::spawn(move || {
            run_output_coalescer(rx, COALESCE_MAX_BYTES, Duration::from_millis(20), |chunk| {
                out_tx.send(chunk.to_vec()).expect("send coalesced chunk");
            });
        });

        // 1. Burst of 100 x 1 KiB chunks (= 100 KiB) should coalesce into 3 x 32 KiB full frames
        //    plus a 4 KiB remainder flushed on timeout.
        let mut expected = Vec::with_capacity(100 * 1024);
        for i in 0..100u8 {
            let chunk = vec![i; 1024];
            expected.extend_from_slice(&chunk);
            tx.send(chunk).expect("send burst chunk");
        }
        let mut collected = Vec::new();
        let mut burst_frames = 0usize;
        while collected.len() < expected.len() {
            let frame = out_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("receive coalesced burst frame");
            assert!(frame.len() <= COALESCE_MAX_BYTES);
            burst_frames += 1;
            collected.extend_from_slice(&frame);
        }
        assert_eq!(collected, expected);
        assert!(
            burst_frames <= 6,
            "expected 100 chunks to coalesce into <= 6 frames, got {burst_frames}"
        );

        // 2. Small interactive chunk flushes on interval even while sender stays open.
        tx.send(b"ping".to_vec()).expect("send small chunk");
        let small = out_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("receive interval-flushed chunk");
        assert_eq!(small, b"ping");

        // 3. Pending bytes flush immediately on channel disconnect (EOF).
        tx.send(b"tail-before-eof".to_vec()).expect("send tail");
        drop(tx);
        let tail = out_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("receive eof-flushed tail");
        assert_eq!(tail, b"tail-before-eof");
        handle.join().expect("join coalescer");
    }

    #[test]
    fn scrollback_ring_wraps_at_capacity_and_preserves_tail_bytes() {
        let mut ring = ScrollbackRing::new(DEFAULT_SCROLLBACK_BYTES);
        assert_eq!(ring.snapshot(), (Vec::new(), 0));

        // Push 100 KiB + 200 KiB = 300 KiB; last 256 KiB must be preserved.
        let part1 = vec![b'A'; 100 * 1024];
        let part2 = vec![b'B'; 200 * 1024];
        ring.push(&part1, 1);
        ring.push(&part2, 2);
        let (snap, seq) = ring.snapshot();
        assert_eq!(seq, 2);
        assert_eq!(snap.len(), DEFAULT_SCROLLBACK_BYTES);
        assert!(snap[..56 * 1024].iter().all(|&b| b == b'A'));
        assert!(snap[56 * 1024..].iter().all(|&b| b == b'B'));

        // Pushing a single chunk larger than capacity keeps its trailing 256 KiB.
        let huge: Vec<u8> = (0..(DEFAULT_SCROLLBACK_BYTES + 1024))
            .map(|i| (i % 251) as u8)
            .collect();
        ring.push(&huge, 9);
        let (snap2, seq2) = ring.snapshot();
        assert_eq!(seq2, 9);
        assert_eq!(snap2.len(), DEFAULT_SCROLLBACK_BYTES);
        assert_eq!(snap2, huge[1024..]);
    }

    #[test]
    fn scrollback_ring_trims_leading_utf8_continuation_bytes_on_wrap() {
        // 4-byte emoji '😀' = [0xF0, 0x9F, 0x98, 0x80].
        // Pushing "😀ok" (6 bytes) into a 5-byte ring drops 0xF0, leaving 3 continuation bytes + "ok".
        let mut ring = ScrollbackRing::new(5);
        ring.push("😀ok".as_bytes(), 1);
        let (snap, seq) = ring.snapshot();
        assert_eq!(seq, 1);
        assert_eq!(std::str::from_utf8(&snap).expect("valid utf8"), "ok");

        // Multi-push wrap cutting a 3-byte char '─' ([0xE2, 0x94, 0x80]) leaving 2 continuation bytes.
        let mut ring2 = ScrollbackRing::new(5);
        ring2.push("a─".as_bytes(), 1); // 4 bytes
        ring2.push("xyz".as_bytes(), 2); // total 7 -> drops 'a' and 0xE2, leaving [0x94, 0x80, 'x', 'y', 'z']
        let (snap2, seq2) = ring2.snapshot();
        assert_eq!(seq2, 2);
        assert_eq!(std::str::from_utf8(&snap2).expect("valid utf8"), "xyz");

        // Trims at most 3 continuation bytes even if more exist.
        let mut ring3 = ScrollbackRing::new(5);
        ring3.push(&[0xFF, 0x80, 0x81, 0x82, 0x83, b'Z'], 1);
        let (snap3, _) = ring3.snapshot();
        assert_eq!(snap3, vec![0x83, b'Z']);

        // Does not trim when the ring has not wrapped.
        let mut ring4 = ScrollbackRing::new(8);
        ring4.push(&[0x80, b'A'], 1);
        let (snap4, _) = ring4.snapshot();
        assert_eq!(snap4, vec![0x80, b'A']);
    }

    #[tokio::test]
    async fn attach_returns_scrollback_and_preserves_live_pty() {
        let (root, home) = (temp_dir("attach"), temp_dir("attach-home"));
        let hub = StreamHub::new();
        let mgr = PtyManager::new(hub.clone());
        mgr.set_env_overrides(isolated_env(&home));

        let info = mgr
            .create("local:sess-attach", &root, None, Some(80), Some(24))
            .expect("create pty");
        let mut sub = hub.subscribe(info.stream_name.clone());
        mgr.write(&info.terminal_id, b"printf 'SCROLLBACK_MARKER_H2\\n'\r")
            .expect("write marker");
        assert!(read_until(&mut sub, "SCROLLBACK_MARKER_H2")
            .await
            .contains("SCROLLBACK_MARKER_H2"));

        // Drop first subscriber (simulating WebView reload) and attach to the existing live PTY.
        drop(sub);
        let attached = mgr.attach(&info.terminal_id).expect("attach pty");
        assert_eq!(attached.terminal.terminal_id, info.terminal_id);
        assert!(attached.terminal.alive);
        assert!(attached.scrollback_seq > 0);
        let replayed = String::from_utf8_lossy(
            &BASE64
                .decode(&attached.scrollback_base64)
                .expect("decode scrollback"),
        )
        .into_owned();
        assert!(
            replayed.contains("SCROLLBACK_MARKER_H2"),
            "expected scrollback to contain marker, got: {replayed:?}"
        );

        // Live PTY remains interactive after reattach.
        let mut sub2 = hub.subscribe(attached.terminal.stream_name.clone());
        mgr.write(&attached.terminal.terminal_id, b"printf 'POST_ATTACH_OK\\n'\r")
            .expect("write post-attach");
        assert!(read_until(&mut sub2, "POST_ATTACH_OK")
            .await
            .contains("POST_ATTACH_OK"));

        assert_eq!(mgr.list("local:sess-attach").len(), 1);
        mgr.close(&info.terminal_id).expect("close");
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[tokio::test]
    async fn new_terminal_subscribe_then_attach_replays_early_output_and_dedupes() {
        let (root, home) = (temp_dir("new-attach"), temp_dir("new-attach-home"));
        let hub = StreamHub::new();
        let mgr = PtyManager::new(hub.clone());
        // Emit a deterministic initial banner via ENV/profile or immediate write before subscribing.
        mgr.set_env_overrides(isolated_env(&home));

        let info = mgr
            .create("local:sess-new-attach", &root, None, Some(80), Some(24))
            .expect("create pty");

        // Produce output BEFORE any subscriber connects (simulating shell prompt emitted during create->subscribe gap).
        // Split the printf args so PTY echo does not match the printed token.
        mgr.write(&info.terminal_id, b"printf '%s%s\\n' 'EARLY_' 'PROMPT_TOKEN'\r")
            .expect("write early token");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let probe = mgr.attach(&info.terminal_id).expect("probe attach");
            let text = String::from_utf8_lossy(
                &BASE64
                    .decode(&probe.scrollback_base64)
                    .expect("decode probe scrollback"),
            )
            .into_owned();
            if text.contains("EARLY_PROMPT_TOKEN") {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for early output in scrollback; got: {text:?}"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // Unified startup path: subscribe first, then attach, replay scrollback, dedupe seq <= scrollback_seq.
        let mut sub = hub.subscribe(info.stream_name.clone());
        let attached = mgr.attach(&info.terminal_id).expect("attach new pty");
        assert!(attached.terminal.alive);
        assert!(attached.scrollback_seq > 0);
        let mut rendered = String::from_utf8_lossy(
            &BASE64
                .decode(&attached.scrollback_base64)
                .expect("decode scrollback"),
        )
        .into_owned();
        assert!(
            rendered.contains("EARLY_PROMPT_TOKEN"),
            "attach must replay output produced before subscribe, got: {rendered:?}"
        );

        // Emit subsequent output after attach and verify dedupe keeps each token once.
        mgr.write(&info.terminal_id, b"printf '%s%s\\n' 'POST_' 'SUBSCRIBE_TOKEN'\r")
            .expect("write post-subscribe token");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline && !rendered.contains("POST_SUBSCRIBE_TOKEN") {
            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(rem, sub.recv()).await {
                Ok(Some(StreamFrame::Bytes { seq, data_base64 })) => {
                    if seq <= attached.scrollback_seq {
                        continue;
                    }
                    rendered.push_str(&String::from_utf8_lossy(
                        &BASE64.decode(data_base64).expect("decode live frame"),
                    ));
                }
                Ok(Some(_)) => {}
                _ => break,
            }
        }
        assert!(rendered.contains("POST_SUBSCRIBE_TOKEN"));
        assert_eq!(
            rendered.matches("EARLY_PROMPT_TOKEN").count(),
            1,
            "early output must not be duplicated, got: {rendered:?}"
        );

        mgr.close(&info.terminal_id).expect("close");
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminate_completes_when_write_is_blocked_and_child_ignores_sighup() {
        let (root, home) = (temp_dir("blocked-write"), temp_dir("blocked-write-home"));
        let hub = StreamHub::new();
        let mgr = Arc::new(PtyManager::new(hub.clone()));
        mgr.set_env_overrides(isolated_env(&home));

        let info = mgr
            .create("local:sess-blocked", &root, None, Some(80), Some(24))
            .expect("create pty");
        let pid = mgr.pid(&info.terminal_id).expect("pty pid");
        let mut sub = hub.subscribe(info.stream_name.clone());

        // Switch to non-canonical mode (so macOS doesn't drop bytes on line overflow instead of
        // blocking), ignore SIGHUP, and replace the shell with `sleep 60`, which never reads stdin.
        mgr.write(
            &info.terminal_id,
            b"stty -icanon -echo; trap '' HUP; printf '%s%s\\n' '__BLOCK_' 'READY__'; exec sleep 60\r",
        )
        .expect("write setup");
        read_until(&mut sub, "__BLOCK_READY__").await;

        let write_started = Arc::new(AtomicBool::new(false));
        let write_finished = Arc::new(AtomicBool::new(false));
        let write_started_bg = Arc::clone(&write_started);
        let write_finished_bg = Arc::clone(&write_finished);
        let mgr_bg = Arc::clone(&mgr);
        let term_id_bg = info.terminal_id.clone();

        let writer_thread = std::thread::spawn(move || {
            let payload = vec![b'x'; 256 * 1024];
            write_started_bg.store(true, Ordering::SeqCst);
            let res = mgr_bg.write(&term_id_bg, &payload);
            write_finished_bg.store(true, Ordering::SeqCst);
            res
        });

        while !write_started.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        // Give the writer thread time to fill the PTY input buffer and block in the kernel.
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(
            !write_finished.load(Ordering::SeqCst),
            "expected large write to block on PTY input buffer"
        );

        let mgr_close = Arc::clone(&mgr);
        let term_id_close = info.terminal_id.clone();
        let started_close = Instant::now();
        let close_res = tokio::time::timeout(
            Duration::from_secs(3),
            tokio::task::spawn_blocking(move || mgr_close.close(&term_id_close)),
        )
        .await
        .expect("terminate must not deadlock on blocked PTY write")
        .expect("close task join");
        close_res.expect("close succeeds");
        assert!(
            started_close.elapsed() < Duration::from_secs(2),
            "terminate took too long: {:?}",
            started_close.elapsed()
        );

        wait_for_pid_esrch(pid, "blocked-write child").await;

        let write_res = tokio::time::timeout(
            Duration::from_secs(2),
            tokio::task::spawn_blocking(move || writer_thread.join().expect("join writer")),
        )
        .await
        .expect("blocked writer thread must unblock after child exit")
        .expect("writer join task");
        assert!(
            write_res.is_err(),
            "blocked write should return error after termination, got: {write_res:?}"
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn startup_guard_kills_and_reaps_child_on_drop() {
        let pair = native_pty_system()
            .openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
            .expect("openpty");
        let mut cmd = CommandBuilder::new("sleep");
        cmd.arg("60");
        let child = pair.slave.spawn_command(cmd).expect("spawn sleep");
        drop(pair.slave);
        let pid = child.process_id().expect("child pid");
        let child_arc = Arc::new(StdMutex::new(ChildHandle {
            child,
            reaped: false,
            exit_status: None,
        }));

        {
            let _guard = StartupGuard(Some(Arc::clone(&child_arc)));
        }

        assert!(child_arc.lock().expect("child lock").reaped, "guard must reap child on drop");
        wait_for_pid_esrch(pid, "startup-guarded child").await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn closing_noisy_pty_does_not_resurrect_or_leak_stream_entry() {
        let (root, home) = (temp_dir("noisy-close"), temp_dir("noisy-close-home"));
        let hub = StreamHub::new();
        let mgr = PtyManager::new(hub.clone());
        mgr.set_env_overrides(isolated_env(&home));

        let info = mgr
            .create("local:noisy", &root, None, Some(80), Some(24))
            .expect("create pty");
        let mut sub = hub.subscribe(info.stream_name.clone());

        // Continuously emit output so the reader/coalescer threads are actively
        // flushing bytes when `close()` disposes the stream.
        mgr.write(
            &info.terminal_id,
            b"printf '%s%s\\n' '__NOISY_' 'START__'; while true; do printf '0123456789abcdef\\n'; done\r",
        )
        .expect("write noisy loop");
        read_until(&mut sub, "__NOISY_START__").await;

        mgr.close(&info.terminal_id).expect("close noisy pty");
        drop(sub);

        // Wait briefly for reader/coalescer threads to finish any in-flight flush.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(
            hub.stream_count(),
            0,
            "disposed PTY stream must not be resurrected or leaked in StreamHub"
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&home);
    }
}

//! SSH remote host supervision: discovery, credential-only-to-RAM handling, tunnels and jj.

use std::collections::HashMap;
use std::future::Future;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::pin::Pin;
use std::process::Stdio;
#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Context, Poll};
use std::time::Duration;

use pt_bridge::{
    ArchiveRiskSummary, VcsDiffDocument, VcsDiffSide, VcsDiffSpec, VcsFileLinesResponse,
    SessionSummary, SshHostConfig,
};
use pt_client::{DaemonClient, ZeroizingToken};
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio::task::{JoinHandle, JoinSet};

use crate::archive::HostDaemonPresence;
use crate::env::{apply_augmented_path, REMOTE_PATH_EXPORT_PREFIX};
use crate::error::FleetError;
use crate::jj::shell_quote;
use crate::vcs::Repo;
use pt_bridge::VcsSnapshot;
use crate::local::{
    build_session_summary, parse_credential_json, parse_record_value, parse_session_file,
    SessionRecord,
};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Maximum stderr bytes retained from a streamed SSH command for diagnostics.
pub const MAX_SSH_STREAM_STDERR_BYTES: usize = 64 * 1024;

/// Result of one remote SSH command execution.
#[derive(Debug, Clone, Default)]
pub struct SshOutput {
    pub status: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Exit status and bounded stderr from a streamed remote SSH command execution.
#[derive(Debug, Clone, Default)]
pub struct SshStreamStatus {
    pub status: Option<i32>,
    pub stderr: String,
}

/// Byte stream used for a forwarded TCP connection.
pub trait TunnelStream: AsyncRead + AsyncWrite + Send + Unpin {}

impl<T: AsyncRead + AsyncWrite + Send + Unpin> TunnelStream for T {}

/// Shared handle to bounded stderr captured from a duplex [`SshExecStream`].
#[derive(Debug, Clone)]
pub struct SshExecStderr {
    buf: Arc<Mutex<Vec<u8>>>,
}

impl SshExecStderr {
    pub fn snapshot(&self) -> String {
        let bytes = self
            .buf
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        String::from_utf8_lossy(&bytes).into_owned()
    }
}

struct SshExecTeardown {
    _stderr_task: Option<AbortOnDrop<()>>,
    _child_guard: Option<Arc<ChildGuard>>,
}

/// Read half of a split [`SshExecStream`].
pub struct SshExecReader {
    inner: Box<dyn AsyncRead + Send + Unpin>,
    _teardown: Arc<SshExecTeardown>,
}

impl AsyncRead for SshExecReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

/// Write half of a split [`SshExecStream`].
pub struct SshExecWriter {
    inner: Box<dyn AsyncWrite + Send + Unpin>,
    _teardown: Arc<SshExecTeardown>,
}

impl AsyncWrite for SshExecWriter {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// Duplex stdio stream attached to a remote command spawned via `ssh -T ... /bin/sh -s`.
///
/// The initial bootstrap script (for example `exec <helper> --stdio`) is written
/// without closing stdin so the spawned remote process inherits an open duplex stdio pair.
/// Dropping the stream (or both split halves) aborts stderr capture and terminates/reaps the
/// underlying `ssh` child process.
pub struct SshExecStream {
    reader: Box<dyn AsyncRead + Send + Unpin>,
    writer: Box<dyn AsyncWrite + Send + Unpin>,
    stderr: SshExecStderr,
    teardown: Arc<SshExecTeardown>,
}

impl SshExecStream {
    /// Wrap arbitrary async reader/writer halves (for tests or custom transports).
    pub fn from_parts(
        reader: Box<dyn AsyncRead + Send + Unpin>,
        writer: Box<dyn AsyncWrite + Send + Unpin>,
    ) -> Self {
        Self {
            reader,
            writer,
            stderr: SshExecStderr {
                buf: Arc::new(Mutex::new(Vec::new())),
            },
            teardown: Arc::new(SshExecTeardown {
                _stderr_task: None,
                _child_guard: None,
            }),
        }
    }

    /// Snapshot bounded stderr bytes captured so far from the SSH process.
    pub fn stderr_snapshot(&self) -> String {
        self.stderr.snapshot()
    }

    /// Clone a handle for inspecting bounded stderr after splitting the stream.
    pub fn stderr_handle(&self) -> SshExecStderr {
        self.stderr.clone()
    }

    /// Split into independent read and write halves plus a bounded stderr handle.
    pub fn into_split(self) -> (SshExecReader, SshExecWriter, SshExecStderr) {
        let reader = SshExecReader {
            inner: self.reader,
            _teardown: Arc::clone(&self.teardown),
        };
        let writer = SshExecWriter {
            inner: self.writer,
            _teardown: self.teardown,
        };
        (reader, writer, self.stderr)
    }
}

impl AsyncRead for SshExecStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.reader).poll_read(cx, buf)
    }
}

impl AsyncWrite for SshExecStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.writer).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.writer).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.writer).poll_shutdown(cx)
    }
}

/// Abstract command and tunnel execution used by [`SshHostProvider`].
pub trait SshRunner: Send + Sync {
    fn run_command<'a>(
        &'a self,
        alias: &'a str,
        command: &'a str,
    ) -> BoxFuture<'a, Result<SshOutput, FleetError>>;

    fn run_command_stream<'a>(
        &'a self,
        alias: &'a str,
        command: &'a str,
        on_stdout: &'a mut (dyn FnMut(&[u8]) -> Result<(), FleetError> + Send),
    ) -> BoxFuture<'a, Result<SshStreamStatus, FleetError>> {
        Box::pin(async move {
            let out = self.run_command(alias, command).await?;
            if out.status == Some(0) {
                on_stdout(out.stdout.as_bytes())?;
            }
            Ok(SshStreamStatus {
                status: out.status,
                stderr: out.stderr,
            })
        })
    }

    fn run_diff<'a>(&'a self, alias:&'a str, command:&'a str) -> BoxFuture<'a,Result<SshOutput,FleetError>> {
        self.run_command(alias,command)
    }

    fn open_tunnel<'a>(
        &'a self,
        alias: &'a str,
        remote_port: u16,
    ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>>;

    /// Spawn a remote process via `ssh -T ... /bin/sh -s`, write `script` (e.g.
    /// `exec <helper> --stdio`), and keep stdin/stdout open as a duplex stream.
    fn spawn_exec_stream<'a>(
        &'a self,
        alias: &'a str,
        script: &'a str,
    ) -> BoxFuture<'a, Result<SshExecStream, FleetError>> {
        let alias = alias.to_string();
        let _ = script;
        Box::pin(async move {
            Err(FleetError::Ssh(format!(
                "duplex exec stream not supported by this ssh runner ({alias})"
            )))
        })
    }
}

fn validate_ssh_alias(alias: &str) -> Result<(), FleetError> {
    if alias.trim().is_empty() {
        return Err(FleetError::InvalidArgument(
            "ssh alias must not be empty".to_string(),
        ));
    }
    if alias.contains('\0') || alias.contains('\n') || alias.contains('\r') {
        return Err(FleetError::InvalidArgument(
            "ssh alias contains control bytes".to_string(),
        ));
    }
    if alias.starts_with('-') {
        return Err(FleetError::InvalidArgument(
            "ssh alias must not start with '-'".to_string(),
        ));
    }
    Ok(())
}

struct ChildGuard {
    child: Mutex<Option<tokio::process::Child>>,
}

impl ChildGuard {
    fn new(child: tokio::process::Child) -> Self {
        Self {
            child: Mutex::new(Some(child)),
        }
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let mut guard = self
            .child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(mut child) = guard.take() {
            let _ = child.start_kill();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let _ = child.wait().await;
                });
            }
        }
    }
}

struct SystemTunnel {
    stdin: tokio::process::ChildStdin,
    stdout: tokio::process::ChildStdout,
    _guard: Arc<ChildGuard>,
}

impl AsyncRead for SystemTunnel {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stdout).poll_read(cx, buf)
    }
}

impl AsyncWrite for SystemTunnel {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.stdin).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stdin).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stdin).poll_shutdown(cx)
    }
}

const SSH_CAPABILITY_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

static SSH_STDIN_NULL_CACHE: OnceLock<Mutex<HashMap<PathBuf, bool>>> = OnceLock::new();

async fn ssh_supports_stdin_null(ssh_bin: &std::ffi::OsStr) -> Result<bool, FleetError> {
    let key = PathBuf::from(ssh_bin);
    let cache = SSH_STDIN_NULL_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(&supported) = cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&key)
    {
        return Ok(supported);
    }

    let null_config = if cfg!(windows) { "NUL" } else { "/dev/null" };
    let mut cmd = tokio::process::Command::new(ssh_bin);
    apply_augmented_path(&mut cmd);
    cmd.args(["-G", "-F", null_config, "-o", "StdinNull=no", "localhost"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|error| FleetError::Spawn(format!("ssh StdinNull probe: {error}")))?;
    let status = tokio::time::timeout(SSH_CAPABILITY_PROBE_TIMEOUT, child.wait())
        .await
        .map_err(|_| FleetError::Timeout("ssh StdinNull probe timed out".to_string()))??;

    if status.code().is_none() {
        return Err(FleetError::Ssh(format!(
            "ssh StdinNull probe terminated without exit code ({status})"
        )));
    }

    let supported = status.success();
    cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(key, supported);
    Ok(supported)
}

fn ssh_exec_args(alias: &str, supports_stdin_null: bool) -> Vec<&str> {
    let mut args = Vec::with_capacity(if supports_stdin_null { 8 } else { 6 });
    args.extend(["-T", "-o", "BatchMode=yes"]);
    if supports_stdin_null {
        args.extend(["-o", "StdinNull=no"]);
    }
    args.extend([alias, "/bin/sh", "-s"]);
    args
}

fn format_sh_stdin(command: &str) -> Result<Vec<u8>, FleetError> {
    if command.contains('\0') {
        return Err(FleetError::InvalidArgument(
            "ssh command contains NUL byte".to_string(),
        ));
    }
    let mut bytes = Vec::with_capacity(command.len() + 1);
    bytes.extend_from_slice(command.as_bytes());
    if !bytes.ends_with(b"\n") {
        bytes.push(b'\n');
    }
    Ok(bytes)
}

async fn write_ssh_stdin(
    mut stdin: tokio::process::ChildStdin,
    script: Vec<u8>,
) -> Result<(), std::io::Error> {
    use tokio::io::AsyncWriteExt;

    match stdin.write_all(&script).await {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::BrokenPipe => return Ok(()),
        Err(err) => return Err(err),
    }
    match stdin.shutdown().await {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
        Err(err) => Err(err),
    }
}

async fn run_ssh_command(
    ssh_bin: &std::ffi::OsStr,
    alias: &str,
    command: &str,
) -> Result<SshOutput, FleetError> {
    use tokio::io::AsyncReadExt;

    validate_ssh_alias(alias)?;
    let script = format_sh_stdin(command)?;
    let supports_stdin_null = ssh_supports_stdin_null(ssh_bin).await?;
    let mut cmd = tokio::process::Command::new(ssh_bin);
    apply_augmented_path(&mut cmd);
    cmd.args(ssh_exec_args(alias, supports_stdin_null))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|error| FleetError::Spawn(format!("ssh: {error}")))?;
    let stdin_pipe = child
        .stdin
        .take()
        .ok_or_else(|| FleetError::Spawn("ssh: stdin pipe unavailable".to_string()))?;
    let mut stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| FleetError::Spawn("ssh: stdout pipe unavailable".to_string()))?;
    let mut stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| FleetError::Spawn("ssh: stderr pipe unavailable".to_string()))?;

    let (stdin_res, stdout_res, stderr_res) = tokio::join!(
        write_ssh_stdin(stdin_pipe, script),
        async {
            let mut buf = Vec::new();
            stdout_pipe.read_to_end(&mut buf).await.map(|_| buf)
        },
        async {
            let mut buf = Vec::new();
            stderr_pipe.read_to_end(&mut buf).await.map(|_| buf)
        },
    );
    stdin_res?;
    let stdout = stdout_res?;
    let stderr = stderr_res?;
    let status = child.wait().await?;

    Ok(SshOutput {
        status: status.code(),
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
    })
}

async fn run_ssh_diff(
    ssh_bin: &std::ffi::OsStr,
    alias: &str,
    command: &str,
) -> Result<SshOutput, FleetError> {
    validate_ssh_alias(alias)?;
    let script = format_sh_stdin(command)?;
    let supports_stdin_null = ssh_supports_stdin_null(ssh_bin).await?;
    let mut cmd = tokio::process::Command::new(ssh_bin);
    apply_augmented_path(&mut cmd);
    cmd.args(ssh_exec_args(alias, supports_stdin_null));
    let out = crate::jj::run_diff_with_stdin(&mut cmd, Some(script)).await?;
    Ok(SshOutput {
        status: out.status.code(),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

struct AbortOnDrop<T>(JoinHandle<T>);

impl<T> AbortOnDrop<T> {
    fn new(handle: JoinHandle<T>) -> Self {
        Self(handle)
    }

    fn abort(&self) {
        self.0.abort();
    }

    async fn join(mut self) -> Result<T, tokio::task::JoinError> {
        (&mut self.0).await
    }
}

impl<T> Drop for AbortOnDrop<T> {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub(crate) async fn run_ssh_command_stream(
    ssh_bin: &std::ffi::OsStr,
    alias: &str,
    command: &str,
    on_stdout: &mut (dyn FnMut(&[u8]) -> Result<(), FleetError> + Send),
) -> Result<SshStreamStatus, FleetError> {
    use tokio::io::AsyncReadExt;

    validate_ssh_alias(alias)?;
    let script = format_sh_stdin(command)?;
    let supports_stdin_null = ssh_supports_stdin_null(ssh_bin).await?;
    let mut cmd = tokio::process::Command::new(ssh_bin);
    apply_augmented_path(&mut cmd);
    cmd.args(ssh_exec_args(alias, supports_stdin_null))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|error| FleetError::Spawn(format!("ssh: {error}")))?;
    let stdin_pipe = child
        .stdin
        .take()
        .ok_or_else(|| FleetError::Spawn("ssh: stdin pipe unavailable".to_string()))?;
    let mut stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| FleetError::Spawn("ssh: stdout pipe unavailable".to_string()))?;
    let mut stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| FleetError::Spawn("ssh: stderr pipe unavailable".to_string()))?;

    let stdin_task = AbortOnDrop::new(tokio::spawn(async move {
        write_ssh_stdin(stdin_pipe, script).await
    }));

    let stderr_task = AbortOnDrop::new(tokio::spawn(async move {
        let mut stderr = Vec::new();
        let mut chunk = vec![0u8; 8192];
        loop {
            match stderr_pipe.read(&mut chunk).await {
                Ok(0) => break,
                Ok(n) => {
                    if stderr.len() < MAX_SSH_STREAM_STDERR_BYTES {
                        let remaining = MAX_SSH_STREAM_STDERR_BYTES - stderr.len();
                        stderr.extend_from_slice(&chunk[..n.min(remaining)]);
                    }
                }
                Err(_) => break,
            }
        }
        stderr
    }));

    let mut chunk = vec![0u8; 32768];
    loop {
        let n = match stdout_pipe.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => n,
            Err(err) => {
                drop(stdout_pipe);
                stdin_task.abort();
                let _ = child.kill().await;
                stderr_task.abort();
                return Err(err.into());
            }
        };
        if let Err(err) = on_stdout(&chunk[..n]) {
            drop(stdout_pipe);
            stdin_task.abort();
            let _ = child.kill().await;
            stderr_task.abort();
            return Err(err);
        }
    }

    if let Ok(Err(err)) = stdin_task.join().await {
        let _ = child.kill().await;
        stderr_task.abort();
        return Err(err.into());
    }
    let status = child.wait().await?;
    let stderr_bytes = stderr_task.join().await.unwrap_or_default();
    Ok(SshStreamStatus {
        status: status.code(),
        stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
    })
}

pub(crate) async fn spawn_ssh_exec_stream(
    ssh_bin: &std::ffi::OsStr,
    alias: &str,
    script: &str,
) -> Result<SshExecStream, FleetError> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    validate_ssh_alias(alias)?;
    let script_bytes = format_sh_stdin(script)?;
    let supports_stdin_null = ssh_supports_stdin_null(ssh_bin).await?;
    let mut cmd = tokio::process::Command::new(ssh_bin);
    apply_augmented_path(&mut cmd);
    cmd.args(ssh_exec_args(alias, supports_stdin_null))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|error| FleetError::Spawn(format!("ssh exec stream: {error}")))?;
    let mut stdin_pipe = child
        .stdin
        .take()
        .ok_or_else(|| FleetError::Spawn("ssh exec stream: stdin pipe unavailable".to_string()))?;
    let stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| FleetError::Spawn("ssh exec stream: stdout pipe unavailable".to_string()))?;
    let mut stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| FleetError::Spawn("ssh exec stream: stderr pipe unavailable".to_string()))?;

    let child_guard = Arc::new(ChildGuard::new(child));
    let stderr_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    let stderr_buf_writer = Arc::clone(&stderr_buf);
    let stderr_task = AbortOnDrop::new(tokio::spawn(async move {
        let mut chunk = vec![0u8; 8192];
        loop {
            match stderr_pipe.read(&mut chunk).await {
                Ok(0) => break,
                Ok(n) => {
                    let mut guard = stderr_buf_writer
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if guard.len() < MAX_SSH_STREAM_STDERR_BYTES {
                        let remaining = MAX_SSH_STREAM_STDERR_BYTES - guard.len();
                        guard.extend_from_slice(&chunk[..n.min(remaining)]);
                    }
                }
                Err(_) => break,
            }
        }
    }));

    // Write the initial shell script (e.g. `exec <helper> --stdio\n`) and flush
    // without closing stdin so the exec'd helper keeps receiving framed bytes.
    if let Err(err) = stdin_pipe.write_all(&script_bytes).await {
        drop(stderr_task);
        drop(child_guard);
        return Err(err.into());
    }
    if let Err(err) = stdin_pipe.flush().await {
        drop(stderr_task);
        drop(child_guard);
        return Err(err.into());
    }

    Ok(SshExecStream {
        reader: Box::new(stdout_pipe),
        writer: Box::new(stdin_pipe),
        stderr: SshExecStderr { buf: stderr_buf },
        teardown: Arc::new(SshExecTeardown {
            _stderr_task: Some(stderr_task),
            _child_guard: Some(child_guard),
        }),
    })
}

/// Default runner that spawns the system `ssh` client in `BatchMode=yes`.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemSshRunner;

impl SshRunner for SystemSshRunner {
    fn run_command<'a>(
        &'a self,
        alias: &'a str,
        command: &'a str,
    ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
        Box::pin(async move { run_ssh_command(std::ffi::OsStr::new("ssh"), alias, command).await })
    }

    fn run_command_stream<'a>(
        &'a self,
        alias: &'a str,
        command: &'a str,
        on_stdout: &'a mut (dyn FnMut(&[u8]) -> Result<(), FleetError> + Send),
    ) -> BoxFuture<'a, Result<SshStreamStatus, FleetError>> {
        Box::pin(async move {
            run_ssh_command_stream(std::ffi::OsStr::new("ssh"), alias, command, on_stdout).await
        })
    }

    fn run_diff<'a>(
        &'a self,
        alias: &'a str,
        command: &'a str,
    ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
        Box::pin(async move { run_ssh_diff(std::ffi::OsStr::new("ssh"), alias, command).await })
    }

    fn spawn_exec_stream<'a>(
        &'a self,
        alias: &'a str,
        script: &'a str,
    ) -> BoxFuture<'a, Result<SshExecStream, FleetError>> {
        Box::pin(async move {
            spawn_ssh_exec_stream(std::ffi::OsStr::new("ssh"), alias, script).await
        })
    }

    fn open_tunnel<'a>(
        &'a self,
        alias: &'a str,
        remote_port: u16,
    ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
        Box::pin(async move {
            validate_ssh_alias(alias)?;
            let mut cmd = tokio::process::Command::new("ssh");
            apply_augmented_path(&mut cmd);
            let mut child = cmd
                .args([
                    "-o",
                    "BatchMode=yes",
                    "-W",
                    &format!("127.0.0.1:{remote_port}"),
                    alias,
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .map_err(|error| FleetError::Spawn(format!("ssh tunnel: {error}")))?;
            let stdin = child
                .stdin
                .take()
                .ok_or_else(|| FleetError::Ssh("ssh tunnel stdin unavailable".to_string()))?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| FleetError::Ssh("ssh tunnel stdout unavailable".to_string()))?;
            let guard = Arc::new(ChildGuard::new(child));
            let tunnel = SystemTunnel {
                stdin,
                stdout,
                _guard: guard,
            };
            Ok(Box::new(tunnel) as Box<dyn TunnelStream>)
        })
    }
}

/// An in-memory remote session fixture used by [`MockSshRunner`] tests.
#[derive(Debug, Clone)]
pub struct MockRemoteSession {
    pub session_id: String,
    pub project_path: String,
    pub title: String,
    pub starred: bool,
    pub model: String,
    pub facet: String,
    pub port: u16,
    pub pid: u32,
    pub token: String,
    pub include_credential: bool,
    pub pid_alive: bool,
    pub credential_path: String,
    pub data_path: String,
}

impl MockRemoteSession {
    pub fn new(
        session_id: impl Into<String>,
        project_path: impl Into<String>,
        port: u16,
        token: impl Into<String>,
    ) -> Self {
        let session_id = session_id.into();
        Self {
            session_id: session_id.clone(),
            project_path: project_path.into(),
            title: "Mock remote session".to_string(),
            starred: false,
            model: "mock/model".to_string(),
            facet: "execute".to_string(),
            port,
            pid: 4242,
            token: token.into(),
            include_credential: true,
            pid_alive: true,
            credential_path: format!("/remote/cred/{session_id}.json"),
            data_path: "~/.local/share/polytoken".to_string(),
        }
    }

    pub fn with_title(mut self, title: impl Into<String>) -> Self {
        self.title = title.into();
        self
    }

    pub fn with_starred(mut self, starred: bool) -> Self {
        self.starred = starred;
        self
    }
}

#[derive(Debug, Default)]
struct MockContinueAction {
    stdout: String,
    revive: Option<(String, u32, u16)>,
}

#[derive(Debug, Default)]
struct MockHostState {
    sessions: Vec<MockRemoteSession>,
    vcs_diff: Option<String>,
    jj_files: HashMap<String, String>,
    tunnel_map: HashMap<u16, u16>,
    fail_next_tunnels: usize,
    fail_next_commands: usize,
    command_delay_ms: u64,
    new_session_stdout: Option<String>,
    continue_action: Option<MockContinueAction>,
}

/// Deterministic `SshRunner` that keeps remote sessions and credentials in memory and
/// forwards tunnels to local loopback ports.
#[derive(Debug, Default)]
pub struct MockSshRunner {
    hosts: Mutex<HashMap<String, MockHostState>>,
    recorded_commands: Mutex<Vec<(String, String)>>,
}

impl MockSshRunner {
    pub fn new() -> Self {
        Self::default()
    }

    fn with_host<R>(&self, alias: &str, f: impl FnOnce(&mut MockHostState) -> R) -> R {
        let mut hosts = self
            .hosts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let host = hosts.entry(alias.to_string()).or_default();
        f(host)
    }

    pub fn add_session(&self, alias: &str, session: MockRemoteSession) {
        self.with_host(alias, |host| host.sessions.push(session));
    }

    pub fn set_vcs_diff(&self, alias: &str, raw_diff: impl Into<String>) {
        self.with_host(alias, |host| host.vcs_diff = Some(raw_diff.into()));
    }

    pub fn set_jj_file(&self, alias: &str, path: impl Into<String>, content: impl Into<String>) {
        self.with_host(alias, |host| {
            host.jj_files.insert(path.into(), content.into());
        });
    }

    pub fn recorded_commands(&self) -> Vec<(String, String)> {
        self.recorded_commands
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub fn set_tunnel_port(&self, alias: &str, remote_port: u16, local_port: u16) {
        self.with_host(alias, |host| {
            host.tunnel_map.insert(remote_port, local_port);
        });
    }

    pub fn fail_next_tunnels(&self, alias: &str, count: usize) {
        self.with_host(alias, |host| host.fail_next_tunnels = count);
    }

    pub fn fail_next_commands(&self, alias: &str, count: usize) {
        self.with_host(alias, |host| host.fail_next_commands = count);
    }

    pub fn set_command_delay_ms(&self, alias: &str, delay_ms: u64) {
        self.with_host(alias, |host| host.command_delay_ms = delay_ms);
    }

    pub fn set_new_session_stdout(&self, alias: &str, stdout: impl Into<String>) {
        self.with_host(alias, |host| host.new_session_stdout = Some(stdout.into()));
    }

    pub fn set_continue_session_stdout(&self, alias: &str, stdout: impl Into<String>) {
        self.with_host(alias, |host| {
            host.continue_action = Some(MockContinueAction {
                stdout: stdout.into(),
                revive: None,
            });
        });
    }

    pub fn set_continue_session_revive(
        &self,
        alias: &str,
        session_id: impl Into<String>,
        new_pid: u32,
        new_port: u16,
        stdout: impl Into<String>,
    ) {
        self.with_host(alias, |host| {
            host.continue_action = Some(MockContinueAction {
                stdout: stdout.into(),
                revive: Some((session_id.into(), new_pid, new_port)),
            });
        });
    }

    pub fn remove_session(&self, alias: &str, session_id: &str) {
        self.with_host(alias, |host| {
            host.sessions.retain(|session| session.session_id != session_id);
        });
    }

    pub fn set_session_credential_available(
        &self,
        alias: &str,
        session_id: &str,
        available: bool,
    ) {
        self.with_host(alias, |host| {
            if let Some(session) = host
                .sessions
                .iter_mut()
                .find(|session| session.session_id == session_id)
            {
                session.include_credential = available;
            }
        });
    }
}

fn render_mock_discovery(sessions: &[MockRemoteSession]) -> String {
    let mut sorted = sessions.to_vec();
    sorted.sort_by(|left, right| left.session_id.cmp(&right.session_id));
    let mut out = String::new();
    for session in sorted {
        let session_json = json!({
            "version": 2,
            "session_id": session.session_id,
            "project_path": session.project_path,
            "created_at": "2026-12-14T10:00:00Z",
            "last_activity_at": "2026-12-14T10:00:00Z",
            "usage_tracking": true,
            "first_user_activity_at": Value::Null,
            "last_user_message_preview": "",
            "initial_model_name": session.model,
            "initial_facet": { "name": session.facet },
            "harness_type": "mock",
            "inferred_title": session.title,
            "parent_session_id": { "kind": "standalone" },
            "starred": session.starred,
        });
        let record = json!({
            "session_id": session.session_id,
            "pid": session.pid,
            "process_start_token": 1,
            "port": session.port,
            "project_path": session.project_path,
            "parent_session_id": { "kind": "standalone" },
            "started_at": "2026-12-14T10:00:00Z",
            "last_heartbeat_at": "2026-12-14T10:00:00Z",
            "model": session.model,
            "session_title": session.title,
            "credential_file_path": session.credential_path,
        });
        let credential = json!({
            "version": 1,
            "kind": "polytoken-daemon-credential",
            "token": session.token,
        });
        out.push_str(&format!("===SESSION {}\n", session.session_id));
        out.push_str("===SESSION_JSON\n");
        out.push_str(&serde_json::to_string(&session_json).unwrap_or_else(|_| "{}".to_string()));
        out.push_str("\n===RECORD_JSON\n");
        out.push_str(&serde_json::to_string(&record).unwrap_or_else(|_| "{}".to_string()));
        out.push_str("\n===CREDENTIAL_JSON\n");
        if session.include_credential {
            out.push_str(
                &serde_json::to_string(&credential).unwrap_or_else(|_| "{}".to_string()),
            );
        }
        if !session.pid_alive {
            out.push_str("\n===PID_DEAD");
        }
        out.push_str("\n===END\n");
    }
    out
}

impl SshRunner for MockSshRunner {
    fn run_command<'a>(
        &'a self,
        alias: &'a str,
        command: &'a str,
    ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
        Box::pin(async move {
            validate_ssh_alias(alias)?;
            self.recorded_commands
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push((alias.to_string(), command.to_string()));
            let cmd_delay = {
                let hosts = self
                    .hosts
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                hosts.get(alias).map(|h| h.command_delay_ms).unwrap_or(0)
            };
            if cmd_delay > 0 {
                tokio::time::sleep(Duration::from_millis(cmd_delay)).await;
            }
            let mut hosts = self
                .hosts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(host) = hosts.get_mut(alias) else {
                return Ok(SshOutput {
                    status: Some(1),
                    stdout: String::new(),
                    stderr: format!("unknown mock ssh host: {alias}"),
                });
            };
            if host.fail_next_commands > 0 {
                host.fail_next_commands -= 1;
                return Err(FleetError::Ssh(format!(
                    "simulated ssh command failure for {alias}"
                )));
            }
            if let Some(marker) = command.split("PT_CHECK_SESSION=").nth(1) {
                let target_id = marker
                    .trim_start_matches('\'')
                    .split(['\'', ';', ' '])
                    .next()
                    .unwrap_or("");
                let stdout = match host
                    .sessions
                    .iter()
                    .find(|session| session.session_id == target_id)
                {
                    Some(session) => format!(
                        "PT_CHECK rec=1 pid_known=1 alive={}\n",
                        if session.pid_alive { 1 } else { 0 }
                    ),
                    None => "PT_CHECK rec=0 pid_known=1 alive=0\n".to_string(),
                };
                return Ok(SshOutput {
                    status: Some(0),
                    stdout,
                    stderr: String::new(),
                });
            }
            if command.contains("===SESSION") {
                let filtered: Vec<MockRemoteSession> = if let Some(rest) =
                    command.split("PT_TRACKED_IDS=").nth(1)
                {
                    let raw_list = rest
                        .trim_start_matches('\'')
                        .split('\'')
                        .next()
                        .unwrap_or("");
                    let tracked: std::collections::HashSet<&str> =
                        raw_list.split_whitespace().collect();
                    host.sessions
                        .iter()
                        .filter(|s| s.pid_alive || tracked.contains(s.session_id.as_str()))
                        .cloned()
                        .collect()
                } else {
                    host.sessions.clone()
                };
                return Ok(SshOutput {
                    status: Some(0),
                    stdout: render_mock_discovery(&filtered),
                    stderr: String::new(),
                });
            }
            if command.contains("'file' 'show'") {
                let requested_path = command
                    .rsplit("'--' ")
                    .next()
                    .map(|raw| raw.trim().trim_start_matches('\'').trim_end_matches('\''))
                    .unwrap_or("");
                if let Some(content) = host.jj_files.get(requested_path.trim_start_matches("root-file:")) {
                    return Ok(SshOutput {
                        status: Some(0),
                        stdout: content.clone(),
                        stderr: String::new(),
                    });
                }
                return Ok(SshOutput {
                    status: Some(1),
                    stdout: String::new(),
                    stderr: format!("No such path: {requested_path}"),
                });
            }
            if command.contains("'op' 'log'") || command.contains("'log' '--no-graph'") || command.contains("jj '--no-pager'") && command.contains("'root'") {
                return Ok(SshOutput { status:Some(0),stdout:"a".repeat(40),stderr:String::new() });
            }
            if command.contains("--no-pager") {
                return Ok(SshOutput {
                    status: Some(0),
                    stdout: host.vcs_diff.clone().unwrap_or_default(),
                    stderr: String::new(),
                });
            }
            if command.contains(" new --no-attach") {
                let stdout = host
                    .new_session_stdout
                    .clone()
                    .unwrap_or_else(|| "session_id=000001-mock\nport=4000\n".to_string());
                return Ok(SshOutput {
                    status: Some(0),
                    stdout,
                    stderr: String::new(),
                });
            }
            if command.contains(" continue ") {
                let verdict_nonce = command
                    .split("PT_LAUNCH_VERDICT_")
                    .nth(1)
                    .map(|rest| {
                        rest.chars()
                            .take_while(|c| c.is_ascii_alphanumeric())
                            .collect::<String>()
                    })
                    .unwrap_or_default();
                let stdout = if let Some(action) = host.continue_action.as_ref() {
                    let stdout = action.stdout.replace("{NONCE}", &verdict_nonce);
                    if let Some((sid, new_pid, new_port)) = action.revive.clone() {
                        if let Some(session) = host
                            .sessions
                            .iter_mut()
                            .find(|session| session.session_id == sid)
                        {
                            session.pid = new_pid;
                            session.port = new_port;
                            session.pid_alive = true;
                        }
                    }
                    stdout
                } else {
                    "session_id=000001-mock\nport=4000\n".to_string()
                };
                return Ok(SshOutput {
                    status: Some(0),
                    stdout,
                    stderr: String::new(),
                });
            }
            Ok(SshOutput {
                status: Some(0),
                stdout: String::new(),
                stderr: String::new(),
            })
        })
    }

    fn open_tunnel<'a>(
        &'a self,
        alias: &'a str,
        remote_port: u16,
    ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
        Box::pin(async move {
            validate_ssh_alias(alias)?;
            let target_port = {
                let mut hosts = self
                    .hosts
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let Some(host) = hosts.get_mut(alias) else {
                    return Err(FleetError::Ssh(format!("unknown mock ssh host: {alias}")));
                };
                if host.fail_next_tunnels > 0 {
                    host.fail_next_tunnels -= 1;
                    return Err(FleetError::Ssh(format!(
                        "simulated tunnel failure for {alias}:{remote_port}"
                    )));
                }
                host.tunnel_map.get(&remote_port).copied().unwrap_or(remote_port)
            };
            let stream = TcpStream::connect(("127.0.0.1", target_port))
                .await
                .map_err(|error| {
                    FleetError::Ssh(format!(
                        "mock tunnel connect {alias}:{remote_port}: {error}"
                    ))
                })?;
            let _ = stream.set_nodelay(true);
            Ok(Box::new(stream) as Box<dyn TunnelStream>)
        })
    }
}

#[derive(Debug, Clone)]
pub struct SshDiscoveredSession {
    pub host_id: String,
    pub config: SshHostConfig,
    pub summary: SessionSummary,
    pub record: Option<SessionRecord>,
    pub credential: Option<ZeroizingToken>,
}

/// Result of resuming an SSH session, including whether Polytome positively proved it
/// launched the discovered live daemon process.
#[derive(Debug, Clone)]
pub struct SshResumedSession {
    pub session: SshDiscoveredSession,
    pub launched_by_polytome: bool,
}

impl SshDiscoveredSession {
    pub fn session_id(&self) -> &str {
        &self.summary.session_id
    }

    pub fn port(&self) -> Option<u16> {
        self.record.as_ref().and_then(|record| record.port)
    }

    pub fn token(&self) -> Option<&ZeroizingToken> {
        self.credential.as_ref()
    }
}

struct RemoteBlock {
    session_id: String,
    session_json: String,
    record_json: String,
    credential_json: String,
    pid_dead: bool,
}

fn parse_discovery_blocks(stdout: &str) -> Result<Vec<RemoteBlock>, FleetError> {
    #[derive(Clone, Copy)]
    enum Section {
        SessionJson,
        RecordJson,
        CredentialJson,
        Other,
    }
    let mut blocks = Vec::new();
    let mut current: Option<RemoteBlock> = None;
    let mut section = Section::Other;
    let flush = |current: &mut Option<RemoteBlock>, blocks: &mut Vec<RemoteBlock>| {
        if let Some(block) = current.take() {
            if !block.session_id.is_empty() {
                blocks.push(block);
            }
        }
    };
    for raw_line in stdout.lines() {
        let line = raw_line.trim_end_matches('\r');
        if let Some(rest) = line.strip_prefix("===SESSION ") {
            flush(&mut current, &mut blocks);
            current = Some(RemoteBlock {
                session_id: rest.trim().to_string(),
                session_json: String::new(),
                record_json: String::new(),
                credential_json: String::new(),
                pid_dead: false,
            });
            section = Section::Other;
        } else if line == "===SESSION_JSON" {
            section = Section::SessionJson;
        } else if line == "===RECORD_JSON" {
            section = Section::RecordJson;
        } else if line == "===CREDENTIAL_JSON" {
            section = Section::CredentialJson;
        } else if line == "===PID_DEAD" {
            if let Some(block) = current.as_mut() {
                block.pid_dead = true;
            }
            section = Section::Other;
        } else if line == "===END" {
            flush(&mut current, &mut blocks);
            section = Section::Other;
        } else if let Some(block) = current.as_mut() {
            match section {
                Section::SessionJson => {
                    block.session_json.push_str(line);
                    block.session_json.push('\n');
                }
                Section::RecordJson => {
                    block.record_json.push_str(line);
                    block.record_json.push('\n');
                }
                Section::CredentialJson => {
                    block.credential_json.push_str(line);
                    block.credential_json.push('\n');
                }
                Section::Other => {}
            }
        }
    }
    flush(&mut current, &mut blocks);
    Ok(blocks)
}

/// An on-demand local TCP loopback tunnel forwarding to a remote HTTP port over SSH.
pub struct LocalTunnel {
    local_addr: SocketAddr,
    shutdown: Option<oneshot::Sender<()>>,
    handle: JoinHandle<()>,
    #[cfg(test)]
    tracked_tasks: Arc<AtomicUsize>,
    #[cfg(test)]
    reaped_tasks: Arc<AtomicUsize>,
}

impl LocalTunnel {
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn local_port(&self) -> u16 {
        self.local_addr.port()
    }

    pub fn base_url(&self) -> String {
        format!("http://{}", self.local_addr)
    }

    #[cfg(test)]
    fn tracked_task_count(&self) -> usize {
        self.tracked_tasks.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    fn reaped_task_count(&self) -> usize {
        self.reaped_tasks.load(Ordering::SeqCst)
    }

    pub async fn close(mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        let _ = (&mut self.handle).await;
    }
}

impl Drop for LocalTunnel {
    fn drop(&mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        self.handle.abort();
    }
}

/// Per-host SSH supervisor.
#[derive(Clone)]
pub struct SshHostProvider {
    config: SshHostConfig,
    runner: Arc<dyn SshRunner>,
    tunnel_open_attempts: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct LaunchVerdict {
    pre_alive: bool,
    token_matched: bool,
    owned_pid: Option<u32>,
}

/// Parse the shell's single anchored, per-invocation verdict trailer line:
/// `PT_LAUNCH_VERDICT_<nonce> pre_alive=<0|1> match=<0|1> pid=<pid|empty>`
///
/// Fails closed (`None`) if the verdict line is missing, duplicated/conflicting,
/// not the final non-empty line, or contains malformed/unknown fields.
fn parse_launch_verdict(stdout: &str, verdict_nonce: &str) -> Option<LaunchVerdict> {
    let prefix = format!("PT_LAUNCH_VERDICT_{verdict_nonce}");
    let mut matched_lines: Vec<(usize, &str)> = Vec::new();
    let mut last_idx = None;
    for (idx, line) in stdout
        .lines()
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .filter(|line| !line.is_empty())
        .enumerate()
    {
        last_idx = Some(idx);
        if line == prefix || line.starts_with(&format!("{prefix} ")) {
            matched_lines.push((idx, line));
        }
    }
    if matched_lines.len() != 1 {
        return None;
    }
    let (matched_idx, line) = matched_lines[0];
    if Some(matched_idx) != last_idx {
        return None;
    }

    let rest = line.strip_prefix(&prefix)?.strip_prefix(' ')?;
    let mut parts = rest.split(' ');
    let pre_part = parts.next()?;
    let match_part = parts.next()?;
    let pid_part = parts.next()?;
    if parts.next().is_some() {
        return None;
    }

    let pre_alive = match pre_part.strip_prefix("pre_alive=")? {
        "0" => false,
        "1" => true,
        _ => return None,
    };
    let token_matched = match match_part.strip_prefix("match=")? {
        "0" => false,
        "1" => true,
        _ => return None,
    };
    let pid_raw = pid_part.strip_prefix("pid=")?;
    let owned_pid = if pid_raw.is_empty() {
        None
    } else {
        Some(pid_raw.parse::<u32>().ok()?)
    };

    Some(LaunchVerdict {
        pre_alive,
        token_matched,
        owned_pid,
    })
}

impl SshHostProvider {
    pub fn new(config: SshHostConfig, runner: Arc<dyn SshRunner>) -> Self {
        Self {
            config,
            runner,
            tunnel_open_attempts: 3,
        }
    }

    pub fn with_system(config: SshHostConfig) -> Self {
        Self::new(config, Arc::new(SystemSshRunner))
    }

    pub fn config(&self) -> &SshHostConfig {
        &self.config
    }

    pub fn host_id(&self) -> &str {
        &self.config.alias
    }

    pub fn polytoken_bin(&self) -> &str {
        self.config
            .polytoken_bin
            .as_deref()
            .unwrap_or("polytoken")
    }

    pub fn data_path(&self) -> &str {
        self.config
            .data_path
            .as_deref()
            .unwrap_or("~/.local/share/polytoken")
    }

    pub fn with_tunnel_open_attempts(mut self, attempts: usize) -> Self {
        self.tunnel_open_attempts = attempts.max(1);
        self
    }

    fn discovery_command(&self, tracked_ids: Option<&std::collections::HashSet<String>>) -> String {
        let sessions_root = format!("{}/sessions-v1", self.data_path().trim_end_matches('/'));
        let mut script = String::new();
        script.push_str("sessions_root=");
        script.push_str(&quote_remote_tilde_path(&sessions_root));
        if let Some(tracked) = tracked_ids {
            let joined = tracked.iter().cloned().collect::<Vec<_>>().join(" ");
            script.push_str("; PT_TRACKED_IDS=");
            script.push_str(&shell_quote(&joined));
            script.push_str(
                "; for d in \"$sessions_root\"/*; do [ -d \"$d\" ] || continue; sid=\"$(basename \"$d\")\"; if [ ! -f \"$d/record.json\" ]; then case \" $PT_TRACKED_IDS \" in *\" $sid \"*) ;; *) continue ;; esac; fi; printf '===SESSION %s\\n' \"$sid\"; printf '===SESSION_JSON\\n'; [ -f \"$d/session.json\" ] && cat \"$d/session.json\"; printf '\\n===RECORD_JSON\\n'; [ -f \"$d/record.json\" ] && cat \"$d/record.json\"; printf '\\n===CREDENTIAL_JSON\\n'; cred=\"\"; rpid=\"\"; if [ -f \"$d/record.json\" ]; then cred=$(sed -n 's/.*\"credential_file_path\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p' \"$d/record.json\" | head -n 1); rpid=$(sed -n 's/.*\"pid\"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' \"$d/record.json\" | head -n 1); fi; if [ -z \"$cred\" ]; then cred=\"$d/credential.json\"; fi; if [ -f \"$cred\" ]; then cat \"$cred\"; fi; if [ -n \"$rpid\" ] && [ \"$rpid\" -gt 0 ] 2>/dev/null && ! kill -0 \"$rpid\" 2>/dev/null; then printf '\\n===PID_DEAD'; fi; printf '\\n===END\\n'; done",
            );
        } else {
            script.push_str(
                "; for d in \"$sessions_root\"/*; do [ -d \"$d\" ] || continue; printf '===SESSION %s\\n' \"$(basename \"$d\")\"; printf '===SESSION_JSON\\n'; [ -f \"$d/session.json\" ] && cat \"$d/session.json\"; printf '\\n===RECORD_JSON\\n'; [ -f \"$d/record.json\" ] && cat \"$d/record.json\"; printf '\\n===CREDENTIAL_JSON\\n'; cred=\"\"; rpid=\"\"; if [ -f \"$d/record.json\" ]; then cred=$(sed -n 's/.*\"credential_file_path\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p' \"$d/record.json\" | head -n 1); rpid=$(sed -n 's/.*\"pid\"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' \"$d/record.json\" | head -n 1); fi; if [ -z \"$cred\" ]; then cred=\"$d/credential.json\"; fi; if [ -f \"$cred\" ]; then cat \"$cred\"; fi; if [ -n \"$rpid\" ] && [ \"$rpid\" -gt 0 ] 2>/dev/null && ! kill -0 \"$rpid\" 2>/dev/null; then printf '\\n===PID_DEAD'; fi; printf '\\n===END\\n'; done",
            );
        }
        script
    }

    pub async fn check_remote_daemon_presence(
        &self,
        session_id: &str,
        known_pid: Option<u32>,
    ) -> HostDaemonPresence {
        let sessions_root = format!("{}/sessions-v1", self.data_path().trim_end_matches('/'));
        let record_file = format!("{sessions_root}/{session_id}/record.json");
        let pid_seed = known_pid.map(|p| p.to_string()).unwrap_or_default();
        let command = format!(
            "PT_CHECK_SESSION={}; rec_file={}; rec=0; [ -f \"$rec_file\" ] && rec=1; pid={}; if [ -z \"$pid\" ] && [ \"$rec\" = 1 ]; then pid=$(sed -n 's/.*\"pid\"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' \"$rec_file\" | head -n 1); fi; pk=0; alive=0; if [ -n \"$pid\" ] && [ \"$pid\" -gt 0 ] 2>/dev/null; then pk=1; kill -0 \"$pid\" 2>/dev/null && alive=1; fi; printf 'PT_CHECK rec=%s pid_known=%s alive=%s\\n' \"$rec\" \"$pk\" \"$alive\"",
            shell_quote(session_id),
            quote_remote_tilde_path(&record_file),
            shell_quote(&pid_seed),
        );
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            self.runner.run_command(&self.config.alias, &command),
        )
        .await;
        let Ok(Ok(output)) = result else {
            return HostDaemonPresence::Unknown {
                detail: format!(
                    "SSH host {} unreachable; cannot verify remote daemon stopped",
                    self.config.alias
                ),
            };
        };
        if output.status != Some(0) {
            return HostDaemonPresence::Unknown {
                detail: format!(
                    "remote liveness check on {} failed: {}",
                    self.config.alias,
                    output.stderr.trim()
                ),
            };
        }
        let Some(line) = output
            .stdout
            .lines()
            .find(|line| line.starts_with("PT_CHECK "))
        else {
            return HostDaemonPresence::Unknown {
                detail: format!("unexpected liveness response from {}", self.config.alias),
            };
        };
        let rec = line.contains("rec=1");
        let pid_known = line.contains("pid_known=1");
        let alive = line.contains("alive=1");
        if alive {
            HostDaemonPresence::Present {
                detail: format!("remote daemon process on {} is still running", self.config.alias),
            }
        } else if rec && !pid_known {
            HostDaemonPresence::Present {
                detail: format!("remote record.json on {} is still present", self.config.alias),
            }
        } else {
            HostDaemonPresence::ConfirmedAbsent
        }
    }

    pub async fn discover_active_and_tracked(
        &self,
        tracked_session_ids: &std::collections::HashSet<String>,
    ) -> Result<Vec<SshDiscoveredSession>, FleetError> {
        self.discover_with_filter(Some(tracked_session_ids)).await
    }

    pub async fn discover_sessions(&self) -> Result<Vec<SshDiscoveredSession>, FleetError> {
        self.discover_with_filter(None).await
    }

    pub async fn discover_session_by_id(
        &self,
        session_id: &str,
    ) -> Result<Option<SshDiscoveredSession>, FleetError> {
        let mut tracked = std::collections::HashSet::new();
        tracked.insert(session_id.to_string());
        let sessions = self.discover_active_and_tracked(&tracked).await?;
        Ok(sessions
            .into_iter()
            .find(|session| session.session_id() == session_id))
    }

    async fn discover_with_filter(
        &self,
        tracked_session_ids: Option<&std::collections::HashSet<String>>,
    ) -> Result<Vec<SshDiscoveredSession>, FleetError> {
        let command = self.discovery_command(tracked_session_ids);
        let output = self
            .runner
            .run_command(&self.config.alias, &command)
            .await?;
        if output.status != Some(0) {
            return Err(FleetError::Ssh(format!(
                "remote discovery on {} failed: {}",
                self.config.alias,
                output.stderr.trim()
            )));
        }
        let blocks = parse_discovery_blocks(&output.stdout)?;
        let mut sessions = Vec::new();
        for block in blocks {
            let session_value: Option<Value> = if block.session_json.trim().is_empty() {
                None
            } else {
                serde_json::from_str(&block.session_json).ok()
            };
            let session_meta = session_value.as_ref().map(parse_session_file);
            let record = if block.record_json.trim().is_empty() {
                None
            } else {
                serde_json::from_str::<Value>(&block.record_json)
                    .ok()
                    .map(|value| parse_record_value(&value))
            };
            let credential = if block.credential_json.trim().is_empty() {
                None
            } else {
                parse_credential_json(
                    &block.credential_json,
                    &format!("{}:{}", self.config.alias, block.session_id),
                )
                .ok()
            };
            let has_active_record = record.is_some() && !block.pid_dead;
            let has_usable_endpoint =
                record.as_ref().and_then(|record| record.port).is_some() && credential.is_some();
            let live = has_active_record;
            let session_dir = PathBuf::from(&block.session_id);
            let mut summary = build_session_summary(
                self.host_id(),
                Some(self.host_id()),
                Some(&session_dir),
                session_meta.as_ref(),
                record.as_ref(),
                live,
            );
            if has_active_record && !has_usable_endpoint {
                summary.activity.discreet_error =
                    Some("remote session credential or port unavailable".to_string());
                summary.archive_risk = ArchiveRiskSummary {
                    requires_double_confirm: true,
                    at_risk_items: vec![
                        "inaccessible remote daemon (active work unverified)".to_string()
                    ],
                };
            }
            sessions.push(SshDiscoveredSession {
                host_id: self.host_id().to_string(),
                config: self.config.clone(),
                summary,
                record,
                credential,
            });
        }
        Ok(sessions)
    }

    pub async fn open_tunnel(&self, remote_port: u16) -> Result<LocalTunnel, FleetError> {
        validate_ssh_alias(&self.config.alias)?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let local_addr = listener.local_addr()?;
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let runner = self.runner.clone();
        let alias = self.config.alias.clone();
        let attempts = self.tunnel_open_attempts;
        #[cfg(test)]
        let tracked_tasks = Arc::new(AtomicUsize::new(0));
        #[cfg(test)]
        let reaped_tasks = Arc::new(AtomicUsize::new(0));
        #[cfg(test)]
        let tracked_tasks_bg = Arc::clone(&tracked_tasks);
        #[cfg(test)]
        let reaped_tasks_bg = Arc::clone(&reaped_tasks);
        let handle = tokio::spawn(async move {
            let mut shutdown = shutdown_rx;
            let mut tasks = JoinSet::new();
            loop {
                tokio::select! {
                    _ = &mut shutdown => break,
                    Some(res) = tasks.join_next(), if !tasks.is_empty() => {
                        #[cfg(test)]
                        {
                            tracked_tasks_bg.store(tasks.len(), Ordering::SeqCst);
                            reaped_tasks_bg.fetch_add(1, Ordering::SeqCst);
                        }
                        if let Err(err) = res {
                            if err.is_panic() {
                                eprintln!(
                                    "pt-fleet: ssh tunnel task for {alias}:{remote_port} panicked: {err}"
                                );
                            }
                        }
                    }
                    accepted = listener.accept() => {
                        let Ok((mut local, _peer)) = accepted else { break; };
                        let runner = runner.clone();
                        let alias = alias.clone();
                        tasks.spawn(async move {
                            for attempt in 0..attempts {
                                match runner.open_tunnel(&alias, remote_port).await {
                                    Ok(mut remote) => {
                                        let _ = tokio::io::copy_bidirectional(&mut local, &mut *remote).await;
                                        return;
                                    }
                                    Err(_) if attempt + 1 < attempts => {
                                        tokio::time::sleep(Duration::from_millis(25)).await;
                                    }
                                    Err(_) => return,
                                }
                            }
                        });
                        #[cfg(test)]
                        tracked_tasks_bg.store(tasks.len(), Ordering::SeqCst);
                    }
                }
            }
            drop(listener);
            tasks.abort_all();
            while let Some(res) = tasks.join_next().await {
                #[cfg(test)]
                {
                    tracked_tasks_bg.store(tasks.len(), Ordering::SeqCst);
                    reaped_tasks_bg.fetch_add(1, Ordering::SeqCst);
                }
                if let Err(err) = res {
                    if err.is_panic() {
                        eprintln!(
                            "pt-fleet: ssh tunnel task for {alias}:{remote_port} panicked during shutdown: {err}"
                        );
                    }
                }
            }
        });
        Ok(LocalTunnel {
            local_addr,
            shutdown: Some(shutdown_tx),
            handle,
            #[cfg(test)]
            tracked_tasks,
            #[cfg(test)]
            reaped_tasks,
        })
    }

    pub async fn daemon_client_for(
        &self,
        session: &SshDiscoveredSession,
    ) -> Result<(Arc<DaemonClient>, LocalTunnel), FleetError> {
        let port = session.port().ok_or_else(|| {
            FleetError::Ssh(format!(
                "remote session {} has no daemon port",
                session.session_id()
            ))
        })?;
        let token = session.credential.clone().ok_or_else(|| FleetError::Credential {
            path: format!("{}:{}", self.config.alias, session.session_id()),
            reason: "remote credential is unavailable".to_string(),
        })?;
        let tunnel = self.open_tunnel(port).await?;
        let client = Arc::new(DaemonClient::new(tunnel.base_url(), token));
        Ok((client, tunnel))
    }

    pub async fn create_session(
        &self,
        project_path: &str,
        model: Option<&str>,
        facet: Option<&str>,
        initial_prompt: Option<&str>,
    ) -> Result<SshDiscoveredSession, FleetError> {
        let quoted_project = quote_remote_tilde_path(project_path);
        let quoted_data = quote_remote_tilde_path(self.data_path());
        let mut command = format!(
            "{}cd {} && POLYTOKEN_DATA_PATH={} {} --working-dir {} new --no-attach",
            REMOTE_PATH_EXPORT_PREFIX,
            quoted_project,
            quoted_data,
            shell_quote(self.polytoken_bin()),
            quoted_project,
        );
        if let Some(model) = model {
            command.push_str(" --model ");
            command.push_str(&shell_quote(model));
        }
        if let Some(facet) = facet {
            command.push_str(" --facet ");
            command.push_str(&shell_quote(facet));
        }
        if let Some(prompt) = initial_prompt {
            command.push_str(" --prompt ");
            command.push_str(&shell_quote(prompt));
        }
        let output = self
            .runner
            .run_command(&self.config.alias, &command)
            .await?;
        if output.status != Some(0) {
            return Err(FleetError::Ssh(format!(
                "remote new session on {} failed: {}",
                self.config.alias,
                output.stderr.trim()
            )));
        }
        let session_id = crate::extract_output_field(&output.stdout, "session_id")
            .or_else(|| crate::extract_output_field(&output.stderr, "session_id"))
            .ok_or_else(|| {
                FleetError::Ssh(format!(
                    "remote new session on {} did not report a session_id",
                    self.config.alias
                ))
            })?;
        let sessions = self.discover_sessions().await?;
        sessions
            .into_iter()
            .find(|session| session.session_id() == session_id)
            .ok_or_else(|| {
                FleetError::Timeout(format!(
                    "remote session {session_id} was not discovered"
                ))
            })
    }

    pub async fn resume_session(
        &self,
        session_id: &str,
    ) -> Result<SshDiscoveredSession, FleetError> {
        self.resume_session_with_ownership(session_id)
            .await
            .map(|resumed| resumed.session)
    }

    pub async fn resume_session_with_ownership(
        &self,
        session_id: &str,
    ) -> Result<SshResumedSession, FleetError> {
        // Fresh positive pre-launch discovery check right before spawning.
        // Missing, already-live, or unreadable sessions must NOT be treated as Polytome-launched.
        let pre_session = self.discover_session_by_id(session_id).await.ok().flatten();
        let confirmed_stopped = pre_session.as_ref().is_some_and(|session| {
            session.summary.lifecycle == pt_bridge::SessionLifecycleState::Stopped
                && session.summary.activity.discreet_error.is_none()
        });
        let pre_pid = pre_session
            .as_ref()
            .and_then(|session| session.record.as_ref())
            .and_then(|record| record.pid);
        let pre_started_at = pre_session
            .as_ref()
            .and_then(|session| session.record.as_ref())
            .and_then(|record| record.started_at.clone());

        let sessions_root = format!("{}/sessions-v1", self.data_path().trim_end_matches('/'));
        let record_file = format!("{sessions_root}/{session_id}/record.json");
        let launch_token = uuid::Uuid::new_v4().simple().to_string();
        let verdict_nonce = uuid::Uuid::new_v4().simple().to_string();
        let command = format!(
            concat!(
                "{}PT_PRE_ALIVE=0; rec_file={}; ",
                "if [ -f \"$rec_file\" ]; then ",
                "rpid=$(sed -n 's/.*\"pid\"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' \"$rec_file\" | head -n 1); ",
                "if [ -n \"$rpid\" ] && [ \"$rpid\" -gt 0 ] 2>/dev/null; then ",
                "kill -0 \"$rpid\" 2>/dev/null && PT_PRE_ALIVE=1; ",
                "else PT_PRE_ALIVE=1; fi; ",
                "fi; ",
                "POLYTOKEN_DATA_PATH={} PT_LAUNCH_TOKEN={} {} continue {} --no-attach; ",
                "pt_status=$?; ",
                "if [ \"$pt_status\" -ne 0 ]; then exit \"$pt_status\"; fi; ",
                "PT_LAUNCH_TOKEN_MATCH=0; PT_LAUNCH_OWNED_PID=; ",
                "if [ \"$PT_PRE_ALIVE\" = \"0\" ] && [ -f \"$rec_file\" ]; then ",
                "post_pid=$(sed -n 's/.*\"pid\"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' \"$rec_file\" | head -n 1); ",
                "if [ -n \"$post_pid\" ] && [ \"$post_pid\" -gt 0 ] 2>/dev/null && kill -0 \"$post_pid\" 2>/dev/null; then ",
                "if [ -r \"/proc/$post_pid/environ\" ]; then ",
                "if tr '\\0' '\\n' < \"/proc/$post_pid/environ\" 2>/dev/null | grep -Fx {} >/dev/null 2>&1; then ",
                "PT_LAUNCH_TOKEN_MATCH=1; PT_LAUNCH_OWNED_PID=\"$post_pid\"; ",
                "fi; ",
                "elif ps eww -p \"$post_pid\" 2>/dev/null | grep -E {} >/dev/null 2>&1; then ",
                "PT_LAUNCH_TOKEN_MATCH=1; PT_LAUNCH_OWNED_PID=\"$post_pid\"; ",
                "fi; ",
                "fi; ",
                "fi; ",
                "printf '\\nPT_LAUNCH_VERDICT_{} pre_alive=%s match=%s pid=%s\\n' \"$PT_PRE_ALIVE\" \"$PT_LAUNCH_TOKEN_MATCH\" \"$PT_LAUNCH_OWNED_PID\""
            ),
            REMOTE_PATH_EXPORT_PREFIX,
            quote_remote_tilde_path(&record_file),
            quote_remote_tilde_path(self.data_path()),
            shell_quote(&launch_token),
            shell_quote(self.polytoken_bin()),
            shell_quote(session_id),
            shell_quote(&format!("PT_LAUNCH_TOKEN={launch_token}")),
            shell_quote(&format!(
                "(^|[[:space:]])PT_LAUNCH_TOKEN={launch_token}([[:space:]]|$)"
            )),
            verdict_nonce,
        );
        let output = self
            .runner
            .run_command(&self.config.alias, &command)
            .await?;
        if output.status != Some(0) {
            return Err(FleetError::Ssh(format!(
                "remote continue {session_id} on {} failed: {}",
                self.config.alias,
                output.stderr.trim()
            )));
        }

        // Fail closed on missing, duplicate/conflicting, or malformed verdict trailer:
        // require a single anchored per-invocation PT_LAUNCH_VERDICT_<nonce> line at the end.
        let verdict = parse_launch_verdict(&output.stdout, &verdict_nonce);
        let pre_alive_explicitly_stopped = verdict.is_some_and(|v| !v.pre_alive);
        // Require process-level launch proof that the resulting daemon carries our unique
        // PT_LAUNCH_TOKEN (not an externally revived daemon that `continue` merely reused).
        let launch_token_matched = verdict.is_some_and(|v| v.token_matched);
        let launch_owned_pid = verdict.and_then(|v| v.owned_pid);
        let reported_session_id = crate::extract_output_field(&output.stdout, "session_id")
            .or_else(|| crate::extract_output_field(&output.stderr, "session_id"));
        let reported_pid = crate::extract_output_field(&output.stdout, "pid")
            .or_else(|| crate::extract_output_field(&output.stderr, "pid"))
            .and_then(|raw| raw.parse::<u32>().ok());
        let reported_port = crate::extract_output_field(&output.stdout, "port")
            .or_else(|| crate::extract_output_field(&output.stderr, "port"))
            .and_then(|raw| raw.parse::<u16>().ok());

        let discovered = self
            .discover_session_by_id(session_id)
            .await?
            .ok_or_else(|| {
                FleetError::Timeout(format!(
                    "remote session {session_id} was not discovered after continue"
                ))
            })?;

        let discovered_pid = discovered.record.as_ref().and_then(|record| record.pid);
        let discovered_port = discovered.record.as_ref().and_then(|record| record.port);
        let discovered_started_at = discovered
            .record
            .as_ref()
            .and_then(|record| record.started_at.as_ref());

        let is_live_healthy = discovered.summary.lifecycle == pt_bridge::SessionLifecycleState::Live
            && discovered.summary.activity.discreet_error.is_none()
            && discovered_pid.is_some_and(|pid| pid > 0);
        let unchanged_pre_record = pre_pid.is_some()
            && discovered_pid == pre_pid
            && pre_started_at.as_ref() == discovered_started_at;
        let session_id_ok = reported_session_id
            .as_deref()
            .is_none_or(|reported| reported == session_id);
        let pid_ok = reported_pid.is_none_or(|rpid| discovered_pid == Some(rpid));
        let port_ok = reported_port.is_none_or(|rport| discovered_port == Some(rport));
        let launch_proof_ok = launch_token_matched
            && launch_owned_pid.is_some_and(|opid| opid > 0 && discovered_pid == Some(opid));

        let launched_by_polytome = confirmed_stopped
            && pre_alive_explicitly_stopped
            && launch_proof_ok
            && is_live_healthy
            && !unchanged_pre_record
            && session_id_ok
            && pid_ok
            && port_ok;

        Ok(SshResumedSession {
            session: discovered,
            launched_by_polytome,
        })
    }

    fn repo<'a>(&'a self,path:&str)->Repo<'a> {
        Repo::remote(self.runner.as_ref(), &self.config.alias,path)
    }
    pub async fn list_vcs_workspaces(&self,path:&str)->Result<Vec<String>,FleetError> {
        self.repo(path).workspaces().await
    }
    pub async fn vcs_status(&self,path:&str,workspace:Option<&str>)->Result<pt_bridge::VcsStatusResponse,FleetError> {
        self.repo(path).select(workspace).await?.status().await
    }
    pub async fn vcs_diff(&self,path:&str,workspace:Option<&str>,spec:&VcsDiffSpec,paths:Option<&[String]>)->Result<VcsDiffDocument,FleetError> {
        self.repo(path).select(workspace).await?.diff(spec,paths).await
    }
    pub async fn vcs_file_lines(&self,repo:&str,workspace:Option<&str>,snapshot:&VcsSnapshot,side:VcsDiffSide,path:&str,range:std::ops::RangeInclusive<u32>)->Result<VcsFileLinesResponse,FleetError> {
        self.repo(repo).select(workspace).await?.lines(snapshot,side,path,range).await
    }

}

fn quote_remote_tilde_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed == "~" {
        "\"$HOME\"".to_string()
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        format!("\"$HOME\"/{}", shell_quote(rest))
    } else {
        shell_quote(trimmed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn create_session_fails_loudly_when_remote_output_omits_session_id() {
        let runner = Arc::new(MockSshRunner::new());
        runner.add_session(
            "devbox",
            MockRemoteSession::new("unrelated-live-sess", "/srv/other", 4123, "tok-other"),
        );
        runner.set_new_session_stdout("devbox", "port=4567\n");

        let config = SshHostConfig {
            alias: "devbox".to_string(),
            data_path: None,
            polytoken_bin: None,
            config_path: None,
        };
        let provider = SshHostProvider::new(config, runner);
        let err = provider
            .create_session("/srv/app", None, None, None)
            .await
            .expect_err("create_session must fail loudly when remote output omits session_id");
        match err {
            FleetError::Ssh(msg) => {
                assert!(
                    msg.contains("session_id"),
                    "error message should mention session_id, got: {msg}"
                );
            }
            other => panic!("expected FleetError::Ssh, got: {other:?}"),
        }
    }

    #[cfg(unix)]
    struct ShellSshRunner {
        home: PathBuf,
    }

    #[cfg(unix)]
    impl SshRunner for ShellSshRunner {
        fn run_command<'a>(
            &'a self,
            alias: &'a str,
            command: &'a str,
        ) -> BoxFuture<'a, Result<SshOutput, FleetError>> {
            Box::pin(async move {
                validate_ssh_alias(alias)?;
                let mut cmd = tokio::process::Command::new("/bin/sh");
                cmd.arg("-c")
                    .arg(command)
                    .env("HOME", &self.home)
                    .kill_on_drop(true);
                let output = cmd
                    .output()
                    .await
                    .map_err(|error| FleetError::Spawn(format!("sh: {error}")))?;
                Ok(SshOutput {
                    status: output.status.code(),
                    stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
                    stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
                })
            })
        }

        fn open_tunnel<'a>(
            &'a self,
            _alias: &'a str,
            _remote_port: u16,
        ) -> BoxFuture<'a, Result<Box<dyn TunnelStream>, FleetError>> {
            Box::pin(async { Err(FleetError::Ssh("not implemented".to_string())) })
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn default_tilde_data_path_expands_home_for_discovery_and_presence() {
        let remote_home = std::env::temp_dir().join(format!(
            "pt-fleet-tilde home-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let session_dir = remote_home.join(".local/share/polytoken/sessions-v1/sess-tilde");
        std::fs::create_dir_all(&session_dir).expect("create remote session dir");

        let cred_path = session_dir.join("credential.json");
        let live_pid = std::process::id();

        std::fs::write(
            session_dir.join("session.json"),
            serde_json::to_string(&json!({
                "version": 2,
                "session_id": "sess-tilde",
                "project_path": "/srv/tilde-app",
                "created_at": "2026-12-14T10:00:00Z",
                "last_activity_at": "2026-12-14T10:00:00Z",
                "usage_tracking": true,
                "first_user_activity_at": Value::Null,
                "last_user_message_preview": "",
                "initial_model_name": "test/model",
                "initial_facet": { "name": "execute" },
                "harness_type": "mock",
                "inferred_title": "Tilde session",
                "parent_session_id": { "kind": "standalone" },
                "starred": false,
            }))
            .unwrap(),
        )
        .expect("write session.json");
        std::fs::write(
            session_dir.join("record.json"),
            serde_json::to_string(&json!({
                "session_id": "sess-tilde",
                "pid": live_pid,
                "process_start_token": 1,
                "port": 4321,
                "project_path": "/srv/tilde-app",
                "parent_session_id": { "kind": "standalone" },
                "started_at": "2026-12-14T10:00:00Z",
                "last_heartbeat_at": "2026-12-14T10:00:00Z",
                "model": "test/model",
                "session_title": "Tilde session",
                "credential_file_path": cred_path.to_string_lossy(),
            }))
            .unwrap(),
        )
        .expect("write record.json");
        std::fs::write(
            &cred_path,
            serde_json::to_string(&json!({
                "version": 1,
                "kind": "polytoken-daemon-credential",
                "token": "tok-tilde",
            }))
            .unwrap(),
        )
        .expect("write credential.json");

        let runner = Arc::new(ShellSshRunner {
            home: remote_home.clone(),
        });
        let provider = SshHostProvider::new(
            SshHostConfig {
                alias: "tilde-box".to_string(),
                data_path: None,
                polytoken_bin: None,
                config_path: None,
            },
            runner,
        );

        let discovered = provider
            .discover_sessions()
            .await
            .expect("discover sessions with default ~/.local/share/polytoken");
        assert_eq!(discovered.len(), 1);
        assert_eq!(discovered[0].session_id(), "sess-tilde");
        assert_eq!(
            discovered[0].summary.lifecycle,
            pt_bridge::SessionLifecycleState::Live
        );
        assert_eq!(discovered[0].port(), Some(4321));
        assert_eq!(
            discovered[0].token().map(ZeroizingToken::expose),
            Some("tok-tilde")
        );

        let present = provider
            .check_remote_daemon_presence("sess-tilde", None)
            .await;
        assert!(
            matches!(present, HostDaemonPresence::Present { .. }),
            "expected Present for live remote record under default ~, got: {present:?}"
        );

        std::fs::remove_file(session_dir.join("record.json")).expect("remove record.json");
        let absent = provider
            .check_remote_daemon_presence("sess-tilde", None)
            .await;
        assert!(
            matches!(absent, HostDaemonPresence::ConfirmedAbsent),
            "expected ConfirmedAbsent after removing record.json, got: {absent:?}"
        );

        let _ = std::fs::remove_dir_all(&remote_home);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn timed_out_system_ssh_command_kills_child_process() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "pt-fleet-ssh-cancel-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let pidfile = dir.join("child.pid");
        let fake_ssh = dir.join("ssh");
        let script = format!(
            "#!/bin/sh\nif [ \"$1\" = \"-G\" ]; then exit 0; fi\necho $$ > '{tmp}'\nmv '{tmp}' '{pid}'\nexec sleep 60\n",
            tmp = dir.join("child.pid.tmp").display(),
            pid = pidfile.display(),
        );
        std::fs::write(&fake_ssh, script).expect("write fake ssh");
        std::fs::set_permissions(&fake_ssh, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake ssh");

        let wait_pid = async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            while tokio::time::Instant::now() < deadline {
                if let Ok(raw) = std::fs::read_to_string(&pidfile) {
                    if let Ok(pid) = raw.trim().parse::<i32>() {
                        if pid > 1 {
                            return pid;
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!("timed out waiting for fake ssh pidfile");
        };

        let child_pid = {
            let fut = run_ssh_command(fake_ssh.as_os_str(), "cancel-host", "true");
            tokio::pin!(fut);
            tokio::select! {
                res = &mut fut => panic!("blocking fake ssh exited unexpectedly: {res:?}"),
                pid = wait_pid => pid,
            }
            // Dropping `fut` here simulates a caller timeout cancelling `SystemSshRunner::run_command`.
        };

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let rc = unsafe { libc::kill(child_pid as libc::pid_t, 0) };
            let err = std::io::Error::last_os_error().raw_os_error();
            if rc == -1 && err == Some(libc::ESRCH) {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "cancelled ssh child pid {child_pid} still alive after drop"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_ssh_command_stream_bounds_stderr_without_deadlocking() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "pt-fleet-ssh-stderr-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let fake_ssh = dir.join("ssh");
        // Write 256 KiB to stderr (4x the 64 KiB cap) and a small payload to stdout.
        let script = "#!/bin/sh\nif [ \"$1\" = \"-G\" ]; then exit 0; fi\ndd if=/dev/zero bs=1024 count=256 2>/dev/null | tr '\\0' 'e' >&2\nprintf 'hello\\n'\nexit 1\n";
        std::fs::write(&fake_ssh, script).expect("write fake ssh");
        std::fs::set_permissions(&fake_ssh, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake ssh");

        let mut received_stdout = Vec::new();
        let status = tokio::time::timeout(
            Duration::from_secs(10),
            run_ssh_command_stream(
                fake_ssh.as_os_str(),
                "stderr-host",
                "ignored",
                &mut |chunk| {
                    received_stdout.extend_from_slice(chunk);
                    Ok(())
                },
            ),
        )
        .await
        .expect("streamed ssh command must drain excess stderr without deadlocking")
        .expect("run_ssh_command_stream should succeed");

        assert_eq!(status.status, Some(1));
        assert_eq!(received_stdout, b"hello\n");
        assert_eq!(status.stderr.len(), MAX_SSH_STREAM_STDERR_BYTES);
        assert!(status.stderr.bytes().all(|b| b == b'e'));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancelling_run_ssh_command_stream_aborts_stderr_reader_and_closes_pipe() {
        use std::os::unix::fs::PermissionsExt;

        struct KillPidOnDrop(Option<i32>);
        impl Drop for KillPidOnDrop {
            fn drop(&mut self) {
                if let Some(pid) = self.0 {
                    unsafe {
                        let _ = libc::kill(pid as libc::pid_t, libc::SIGKILL);
                    }
                }
            }
        }

        let dir = std::env::temp_dir().join(format!(
            "pt-fleet-ssh-stream-cancel-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let grandchild_pid_tmp = dir.join("grandchild.pid.tmp");
        let grandchild_pid_file = dir.join("grandchild.pid");
        let closed_marker = dir.join("stderr-closed");
        let fake_ssh = dir.join("ssh");
        // Spawn a grandchild that inherits stderr and keeps writing to it until the read end
        // is closed (EPIPE). Dropping `run_ssh_command_stream` kills the direct child, so the
        // stderr pipe only closes if the stderr reader task is aborted on drop.
        let script = format!(
            "#!/bin/sh\nif [ \"$1\" = \"-G\" ]; then exit 0; fi\n(\n  trap '' PIPE\n  echo $$ > '{gc_tmp}'\n  mv '{gc_tmp}' '{gc_pid}'\n  while printf 'x' >&2 2>/dev/null; do\n    sleep 0.02\n  done\n  echo closed > '{closed}'\n) </dev/null >/dev/null &\nprintf 'ready\\n'\nexec sleep 60\n",
            gc_tmp = grandchild_pid_tmp.display(),
            gc_pid = grandchild_pid_file.display(),
            closed = closed_marker.display(),
        );
        std::fs::write(&fake_ssh, script).expect("write fake ssh");
        std::fs::set_permissions(&fake_ssh, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake ssh");

        let (ready_tx, ready_rx) = oneshot::channel::<()>();
        let mut ready_tx = Some(ready_tx);
        let mut seen_stdout = Vec::new();
        let mut on_stdout = |chunk: &[u8]| {
            seen_stdout.extend_from_slice(chunk);
            if seen_stdout.windows(b"ready".len()).any(|w| w == b"ready") {
                if let Some(tx) = ready_tx.take() {
                    let _ = tx.send(());
                }
            }
            Ok(())
        };

        let wait_ready_and_grandchild = async {
            let _ = ready_rx.await;
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            while tokio::time::Instant::now() < deadline {
                if let Ok(raw) = std::fs::read_to_string(&grandchild_pid_file) {
                    if let Ok(pid) = raw.trim().parse::<i32>() {
                        if pid > 1 {
                            return pid;
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!("timed out waiting for grandchild pidfile");
        };

        let mut grandchild_guard = KillPidOnDrop(None);
        {
            let fut = run_ssh_command_stream(
                fake_ssh.as_os_str(),
                "cancel-stream-host",
                "ignored",
                &mut on_stdout,
            );
            tokio::pin!(fut);
            let gc_pid = tokio::select! {
                res = &mut fut => panic!("blocking fake ssh exited unexpectedly: {res:?}"),
                pid = wait_ready_and_grandchild => pid,
            };
            grandchild_guard.0 = Some(gc_pid);
            // Dropping `fut` here simulates cancelling `run_ssh_command_stream`.
        }

        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while !closed_marker.exists() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "stderr pipe remained open after cancelling run_ssh_command_stream (stderr reader task leaked)"
            );
            tokio::time::sleep(Duration::from_millis(15)).await;
        }

        let gc_pid = grandchild_guard.0.expect("grandchild pid");
        let exit_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let rc = unsafe { libc::kill(gc_pid as libc::pid_t, 0) };
            let err = std::io::Error::last_os_error().raw_os_error();
            if rc == -1 && err == Some(libc::ESRCH) {
                break;
            }
            assert!(
                tokio::time::Instant::now() < exit_deadline,
                "grandchild pid {gc_pid} did not exit after stderr pipe closed"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        grandchild_guard.0 = None;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn open_tunnel_reaps_completed_connection_tasks_while_alive() {
        let backend = TcpListener::bind("127.0.0.1:0").await.expect("bind backend");
        let backend_port = backend.local_addr().expect("backend addr").port();
        let backend_task = tokio::spawn(async move {
            while let Ok((mut stream, _)) = backend.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 64];
                    if let Ok(n) = stream.read(&mut buf).await {
                        if n > 0 {
                            let _ = stream.write_all(&buf[..n]).await;
                        }
                    }
                    let _ = stream.shutdown().await;
                });
            }
        });

        let runner = Arc::new(MockSshRunner::new());
        runner.set_tunnel_port("tunnel-host", 9001, backend_port);
        let provider = SshHostProvider::new(
            SshHostConfig {
                alias: "tunnel-host".to_string(),
                data_path: None,
                polytoken_bin: None,
                config_path: None,
            },
            runner,
        );

        let tunnel = provider.open_tunnel(9001).await.expect("open tunnel");
        let addr = tunnel.local_addr();

        for i in 0..5 {
            let mut client = TcpStream::connect(addr).await.expect("connect tunnel");
            let payload = format!("ping-{i}");
            client.write_all(payload.as_bytes()).await.expect("write");
            client.shutdown().await.expect("shutdown write");
            let mut reply = Vec::new();
            client.read_to_end(&mut reply).await.expect("read");
            assert_eq!(reply, payload.as_bytes());
        }

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tunnel.tracked_task_count() > 0 || tunnel.reaped_task_count() < 5 {
            assert!(
                tokio::time::Instant::now() < deadline,
                "expected completed tunnel tasks to be reaped while tunnel stays alive: tracked={}, reaped={}",
                tunnel.tracked_task_count(),
                tunnel.reaped_task_count(),
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(tunnel.tracked_task_count(), 0);
        assert_eq!(tunnel.reaped_task_count(), 5);

        // Verify the tunnel is still alive and serves new connections after reaping.
        let mut client = TcpStream::connect(addr).await.expect("reconnect tunnel");
        client.write_all(b"still-alive").await.expect("write");
        client.shutdown().await.expect("shutdown write");
        let mut reply = Vec::new();
        client.read_to_end(&mut reply).await.expect("read");
        assert_eq!(reply, b"still-alive");

        tunnel.close().await;
        backend_task.abort();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ssh_exec_paths_invoke_bin_sh_and_pipe_posix_script_over_stdin() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "pt-fleet-ssh-posix-sh-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let argv_file = dir.join("argv.log");
        let stdin_file = dir.join("stdin.log");
        let fake_ssh = dir.join("ssh");
        let fake_script = format!(
            concat!(
                "#!/bin/sh\n",
                "if [ \"$1\" = \"-G\" ]; then\n",
                "  exit 0\n",
                "fi\n",
                ": > '{argv}'\n",
                "for arg in \"$@\"; do\n",
                "  printf '%s\\n' \"$arg\" >> '{argv}'\n",
                "done\n",
                "cat > '{stdin}'\n",
                "exec /bin/sh -s < '{stdin}'\n",
            ),
            argv = argv_file.display(),
            stdin = stdin_file.display(),
        );
        std::fs::write(&fake_ssh, fake_script).expect("write fake ssh");
        std::fs::set_permissions(&fake_ssh, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake ssh");

        let posix_script = r#"sessions_root='a'\''b\c'; printf 'ok:%s\n' "$sessions_root""#;
        let expected_argv = "-T\n-o\nBatchMode=yes\n-o\nStdinNull=no\nfish-host\n/bin/sh\n-s\n";
        let expected_stdin = format!("{posix_script}\n");

        // 1. run_ssh_command
        let out = run_ssh_command(fake_ssh.as_os_str(), "fish-host", posix_script)
            .await
            .expect("run_ssh_command should succeed");
        assert_eq!(out.status, Some(0), "stderr: {}", out.stderr);
        assert_eq!(out.stdout, "ok:a'b\\c\n");
        assert_eq!(std::fs::read_to_string(&argv_file).unwrap(), expected_argv);
        assert_eq!(
            std::fs::read_to_string(&stdin_file).unwrap(),
            expected_stdin
        );

        // 2. run_ssh_command_stream
        let mut streamed = Vec::new();
        let stream_status = run_ssh_command_stream(
            fake_ssh.as_os_str(),
            "fish-host",
            posix_script,
            &mut |chunk| {
                streamed.extend_from_slice(chunk);
                Ok(())
            },
        )
        .await
        .expect("run_ssh_command_stream should succeed");
        assert_eq!(stream_status.status, Some(0), "stderr: {}", stream_status.stderr);
        assert_eq!(String::from_utf8(streamed).unwrap(), "ok:a'b\\c\n");
        assert_eq!(std::fs::read_to_string(&argv_file).unwrap(), expected_argv);
        assert_eq!(
            std::fs::read_to_string(&stdin_file).unwrap(),
            expected_stdin
        );

        // 3. run_ssh_diff (SystemSshRunner::run_diff)
        let diff_script = format!("{posix_script}\n");
        let diff_out = run_ssh_diff(fake_ssh.as_os_str(), "fish-host", &diff_script)
            .await
            .expect("run_ssh_diff should succeed");
        assert_eq!(diff_out.status, Some(0), "stderr: {}", diff_out.stderr);
        assert_eq!(diff_out.stdout, "ok:a'b\\c\n");
        assert_eq!(std::fs::read_to_string(&argv_file).unwrap(), expected_argv);
        // Should not double the trailing newline when one is already present.
        assert_eq!(std::fs::read_to_string(&stdin_file).unwrap(), diff_script);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ssh_exec_paths_surface_stderr_on_early_exit_broken_pipe() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "pt-fleet-ssh-epipe-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let fake_ssh = dir.join("ssh");
        // Exit immediately without reading stdin to force BrokenPipe on a large script write.
        let fake_script = "#!/bin/sh\nprintf 'Permission denied (publickey).\\n' >&2\nexit 255\n";
        std::fs::write(&fake_ssh, fake_script).expect("write fake ssh");
        std::fs::set_permissions(&fake_ssh, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake ssh");

        // 512 KiB script exceeds the OS pipe buffer so write_all reliably observes BrokenPipe.
        let large_script = format!("# {}\ntrue\n", "x".repeat(512 * 1024));

        let out = run_ssh_command(fake_ssh.as_os_str(), "auth-fail-host", &large_script)
            .await
            .expect("run_ssh_command should surface ssh exit/stderr instead of BrokenPipe");
        assert_eq!(out.status, Some(255));
        assert!(
            out.stderr.contains("Permission denied (publickey)."),
            "unexpected stderr: {}",
            out.stderr
        );

        let mut streamed = Vec::new();
        let stream_status = run_ssh_command_stream(
            fake_ssh.as_os_str(),
            "auth-fail-host",
            &large_script,
            &mut |chunk| {
                streamed.extend_from_slice(chunk);
                Ok(())
            },
        )
        .await
        .expect("run_ssh_command_stream should surface ssh exit/stderr instead of BrokenPipe");
        assert_eq!(stream_status.status, Some(255));
        assert!(streamed.is_empty());
        assert!(
            stream_status.stderr.contains("Permission denied (publickey)."),
            "unexpected stderr: {}",
            stream_status.stderr
        );

        let diff_out = run_ssh_diff(fake_ssh.as_os_str(), "auth-fail-host", &large_script)
            .await
            .expect("run_ssh_diff should surface ssh exit/stderr instead of BrokenPipe");
        assert_eq!(diff_out.status, Some(255));
        assert!(
            diff_out.stderr.contains("Permission denied (publickey)."),
            "unexpected stderr: {}",
            diff_out.stderr
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ssh_exec_paths_reject_interior_nul_before_spawning_ssh() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "pt-fleet-ssh-nul-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let spawned_marker = dir.join("spawned");
        let fake_ssh = dir.join("ssh");
        let fake_script = format!(
            "#!/bin/sh\necho spawned > '{}'\nexit 0\n",
            spawned_marker.display()
        );
        std::fs::write(&fake_ssh, fake_script).expect("write fake ssh");
        std::fs::set_permissions(&fake_ssh, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake ssh");

        let nul_command = "printf 'before\0after'";

        let cmd_err = run_ssh_command(fake_ssh.as_os_str(), "nul-host", nul_command)
            .await
            .expect_err("run_ssh_command must reject interior NUL");
        assert!(
            matches!(cmd_err, FleetError::InvalidArgument(_)),
            "expected InvalidArgument from run_ssh_command, got: {cmd_err:?}"
        );

        let stream_err = run_ssh_command_stream(
            fake_ssh.as_os_str(),
            "nul-host",
            nul_command,
            &mut |_| Ok(()),
        )
        .await
        .expect_err("run_ssh_command_stream must reject interior NUL");
        assert!(
            matches!(stream_err, FleetError::InvalidArgument(_)),
            "expected InvalidArgument from run_ssh_command_stream, got: {stream_err:?}"
        );

        let diff_err = run_ssh_diff(fake_ssh.as_os_str(), "nul-host", nul_command)
            .await
            .expect_err("run_ssh_diff must reject interior NUL");
        assert!(
            matches!(diff_err, FleetError::InvalidArgument(_)),
            "expected InvalidArgument from run_ssh_diff, got: {diff_err:?}"
        );

        assert!(
            !spawned_marker.exists(),
            "ssh binary must not be spawned (even for capability probe) when command contains NUL"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ssh_stdin_null_probe_caches_supported_and_unsupported_binaries() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "pt-fleet-ssh-stdinnull-probe-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let make_fake_ssh = |name: &str, probe_exit: i32| {
            let ssh_path = dir.join(name);
            let probe_log = dir.join(format!("{name}.probes"));
            let argv_log = dir.join(format!("{name}.argv"));
            let script = format!(
                concat!(
                    "#!/bin/sh\n",
                    "if [ \"$1\" = \"-G\" ]; then\n",
                    "  printf '%s\\n' \"$*\" >> '{probe_log}'\n",
                    "  exit {probe_exit}\n",
                    "fi\n",
                    ": > '{argv_log}'\n",
                    "for arg in \"$@\"; do\n",
                    "  printf '%s\\n' \"$arg\" >> '{argv_log}'\n",
                    "done\n",
                    "exec /bin/sh -s\n",
                ),
                probe_log = probe_log.display(),
                probe_exit = probe_exit,
                argv_log = argv_log.display(),
            );
            std::fs::write(&ssh_path, script).expect("write fake ssh");
            std::fs::set_permissions(&ssh_path, std::fs::Permissions::from_mode(0o755))
                .expect("chmod fake ssh");
            (ssh_path, probe_log, argv_log)
        };

        // 1. Modern OpenSSH binary that supports StdinNull=no.
        let (modern_ssh, modern_probes, modern_argv) = make_fake_ssh("ssh-modern", 0);
        let expected_modern_argv =
            "-T\n-o\nBatchMode=yes\n-o\nStdinNull=no\nmodern-host\n/bin/sh\n-s\n";

        let out = run_ssh_command(modern_ssh.as_os_str(), "modern-host", "printf 'm1\\n'")
            .await
            .expect("modern run_ssh_command");
        assert_eq!(out.status, Some(0));
        assert_eq!(out.stdout, "m1\n");
        assert_eq!(
            std::fs::read_to_string(&modern_argv).unwrap(),
            expected_modern_argv
        );

        let mut streamed = Vec::new();
        let stream_status = run_ssh_command_stream(
            modern_ssh.as_os_str(),
            "modern-host",
            "printf 'm2\\n'",
            &mut |chunk| {
                streamed.extend_from_slice(chunk);
                Ok(())
            },
        )
        .await
        .expect("modern run_ssh_command_stream");
        assert_eq!(stream_status.status, Some(0));
        assert_eq!(streamed, b"m2\n");
        assert_eq!(
            std::fs::read_to_string(&modern_argv).unwrap(),
            expected_modern_argv
        );

        let diff_out = run_ssh_diff(modern_ssh.as_os_str(), "modern-host", "printf 'm3\\n'")
            .await
            .expect("modern run_ssh_diff");
        assert_eq!(diff_out.status, Some(0));
        assert_eq!(diff_out.stdout, "m3\n");
        assert_eq!(
            std::fs::read_to_string(&modern_argv).unwrap(),
            expected_modern_argv
        );

        let modern_probe_lines: Vec<String> = std::fs::read_to_string(&modern_probes)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();
        assert_eq!(
            modern_probe_lines,
            vec!["-G -F /dev/null -o StdinNull=no localhost".to_string()],
            "probe must run exactly once per ssh_bin path"
        );

        // 2. Older OpenSSH binary that rejects StdinNull=no.
        let (legacy_ssh, legacy_probes, legacy_argv) = make_fake_ssh("ssh-legacy", 255);
        let expected_legacy_argv = "-T\n-o\nBatchMode=yes\nlegacy-host\n/bin/sh\n-s\n";

        let out = run_ssh_command(legacy_ssh.as_os_str(), "legacy-host", "printf 'l1\\n'")
            .await
            .expect("legacy run_ssh_command");
        assert_eq!(out.status, Some(0));
        assert_eq!(out.stdout, "l1\n");
        assert_eq!(
            std::fs::read_to_string(&legacy_argv).unwrap(),
            expected_legacy_argv
        );

        let mut streamed = Vec::new();
        let stream_status = run_ssh_command_stream(
            legacy_ssh.as_os_str(),
            "legacy-host",
            "printf 'l2\\n'",
            &mut |chunk| {
                streamed.extend_from_slice(chunk);
                Ok(())
            },
        )
        .await
        .expect("legacy run_ssh_command_stream");
        assert_eq!(stream_status.status, Some(0));
        assert_eq!(streamed, b"l2\n");
        assert_eq!(
            std::fs::read_to_string(&legacy_argv).unwrap(),
            expected_legacy_argv
        );

        let diff_out = run_ssh_diff(legacy_ssh.as_os_str(), "legacy-host", "printf 'l3\\n'")
            .await
            .expect("legacy run_ssh_diff");
        assert_eq!(diff_out.status, Some(0));
        assert_eq!(diff_out.stdout, "l3\n");
        assert_eq!(
            std::fs::read_to_string(&legacy_argv).unwrap(),
            expected_legacy_argv
        );

        let legacy_probe_lines: Vec<String> = std::fs::read_to_string(&legacy_probes)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();
        assert_eq!(
            legacy_probe_lines,
            vec!["-G -F /dev/null -o StdinNull=no localhost".to_string()],
            "probe must run exactly once per ssh_bin path even when unsupported"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ssh_stdin_null_probe_inconclusive_failures_error_without_caching_or_exec() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "pt-fleet-ssh-stdinnull-inconclusive-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let sentinel = dir.join("exec.sentinel");
        let argv_log = dir.join("ssh.argv");
        let fake_ssh = dir.join("ssh-signal");
        let signal_script = format!(
            concat!(
                "#!/bin/sh\n",
                "if [ \"$1\" = \"-G\" ]; then\n",
                "  kill -TERM $$\n",
                "fi\n",
                "echo executed > '{sentinel}'\n",
                "exit 0\n",
            ),
            sentinel = sentinel.display(),
        );
        std::fs::write(&fake_ssh, signal_script).expect("write signal ssh");
        std::fs::set_permissions(&fake_ssh, std::fs::Permissions::from_mode(0o755))
            .expect("chmod signal ssh");

        // 1. Signal termination in the probe must fail across all exec paths without running ssh.
        let cmd_err = run_ssh_command(fake_ssh.as_os_str(), "sig-host", "printf 'hi\\n'")
            .await
            .expect_err("run_ssh_command must fail when probe is killed by signal");
        assert!(
            matches!(cmd_err, FleetError::Ssh(_)),
            "expected FleetError::Ssh from run_ssh_command, got: {cmd_err:?}"
        );

        let stream_err = run_ssh_command_stream(
            fake_ssh.as_os_str(),
            "sig-host",
            "printf 'hi\\n'",
            &mut |_| Ok(()),
        )
        .await
        .expect_err("run_ssh_command_stream must fail when probe is killed by signal");
        assert!(
            matches!(stream_err, FleetError::Ssh(_)),
            "expected FleetError::Ssh from run_ssh_command_stream, got: {stream_err:?}"
        );

        let diff_err = run_ssh_diff(fake_ssh.as_os_str(), "sig-host", "printf 'hi\\n'")
            .await
            .expect_err("run_ssh_diff must fail when probe is killed by signal");
        assert!(
            matches!(diff_err, FleetError::Ssh(_)),
            "expected FleetError::Ssh from run_ssh_diff, got: {diff_err:?}"
        );

        assert!(
            !sentinel.exists(),
            "real ssh command must not run when StdinNull probe fails inconclusively"
        );

        // 2. Replace the same ssh_bin path with a working binary; the prior failure must not be cached.
        let working_script = format!(
            concat!(
                "#!/bin/sh\n",
                "if [ \"$1\" = \"-G\" ]; then\n",
                "  exit 0\n",
                "fi\n",
                ": > '{argv_log}'\n",
                "for arg in \"$@\"; do\n",
                "  printf '%s\\n' \"$arg\" >> '{argv_log}'\n",
                "done\n",
                "exec /bin/sh -s\n",
            ),
            argv_log = argv_log.display(),
        );
        std::fs::write(&fake_ssh, &working_script).expect("overwrite with working ssh");
        std::fs::set_permissions(&fake_ssh, std::fs::Permissions::from_mode(0o755))
            .expect("chmod working ssh");

        let expected_argv = "-T\n-o\nBatchMode=yes\n-o\nStdinNull=no\nsig-host\n/bin/sh\n-s\n";
        let out = run_ssh_command(fake_ssh.as_os_str(), "sig-host", "printf 'recovered\\n'")
            .await
            .expect("subsequent call after fixing ssh binary must succeed");
        assert_eq!(out.status, Some(0));
        assert_eq!(out.stdout, "recovered\n");
        assert_eq!(std::fs::read_to_string(&argv_log).unwrap(), expected_argv);

        // 3. Spawn failure must also return FleetError::Spawn across all exec paths and remain uncached.
        let missing_ssh = dir.join("ssh-missing");
        let spawn_cmd_err = run_ssh_command(missing_ssh.as_os_str(), "sig-host", "true")
            .await
            .expect_err("run_ssh_command must fail when probe cannot spawn");
        assert!(
            matches!(spawn_cmd_err, FleetError::Spawn(_)),
            "expected FleetError::Spawn, got: {spawn_cmd_err:?}"
        );
        let spawn_stream_err =
            run_ssh_command_stream(missing_ssh.as_os_str(), "sig-host", "true", &mut |_| Ok(()))
                .await
                .expect_err("run_ssh_command_stream must fail when probe cannot spawn");
        assert!(
            matches!(spawn_stream_err, FleetError::Spawn(_)),
            "expected FleetError::Spawn, got: {spawn_stream_err:?}"
        );
        let spawn_diff_err = run_ssh_diff(missing_ssh.as_os_str(), "sig-host", "true")
            .await
            .expect_err("run_ssh_diff must fail when probe cannot spawn");
        assert!(
            matches!(spawn_diff_err, FleetError::Spawn(_)),
            "expected FleetError::Spawn, got: {spawn_diff_err:?}"
        );

        std::fs::write(&missing_ssh, &working_script).expect("create previously missing ssh");
        std::fs::set_permissions(&missing_ssh, std::fs::Permissions::from_mode(0o755))
            .expect("chmod previously missing ssh");

        let recovered = run_ssh_command(missing_ssh.as_os_str(), "sig-host", "printf 'spawn-ok\\n'")
            .await
            .expect("call after creating ssh binary must succeed");
        assert_eq!(recovered.status, Some(0));
        assert_eq!(recovered.stdout, "spawn-ok\n");
        assert_eq!(std::fs::read_to_string(&argv_log).unwrap(), expected_argv);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn spawn_ssh_exec_stream_duplex_bounded_stderr_and_teardown() {
        use std::os::unix::fs::PermissionsExt;
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let dir = std::env::temp_dir().join(format!(
            "pt-fleet-ssh-exec-stream-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let argv_log = dir.join("ssh.argv");
        let pid_file = dir.join("child.pid");
        let fake_ssh = dir.join("fake-ssh");
        let fake_ssh_script = format!(
            concat!(
                "#!/bin/sh\n",
                "if [ \"$1\" = \"-G\" ]; then\n",
                "  exit 0\n",
                "fi\n",
                ": > '{argv_log}'\n",
                "for arg in \"$@\"; do\n",
                "  printf '%s\\n' \"$arg\" >> '{argv_log}'\n",
                "done\n",
                "exec /bin/sh -s\n",
            ),
            argv_log = argv_log.display(),
        );
        std::fs::write(&fake_ssh, &fake_ssh_script).expect("write fake ssh");
        std::fs::set_permissions(&fake_ssh, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake ssh");

        // Pre-spawn NUL rejection and alias validation.
        let nul_err = spawn_ssh_exec_stream(fake_ssh.as_os_str(), "demo", "echo hi\0there")
            .await
            .err()
            .expect("NUL byte in script must be rejected");
        assert!(matches!(nul_err, FleetError::InvalidArgument(_)));

        let alias_err = spawn_ssh_exec_stream(fake_ssh.as_os_str(), "-bad", "true")
            .await
            .err()
            .expect("leading dash alias must be rejected");
        assert!(matches!(alias_err, FleetError::InvalidArgument(_)));

        // Spawn an interactive helper script via `exec` that writes its PID, emits bounded
        // stderr noise (> MAX_SSH_STREAM_STDERR_BYTES), echoes stdin lines, and stays alive.
        let echo_helper = dir.join("echo-helper.sh");
        let echo_helper_script = format!(
            concat!(
                "#!/bin/sh\n",
                "echo $$ > '{pid_file}'\n",
                "head -c 100000 /dev/zero | tr '\\0' 'E' >&2\n",
                "printf 'READY\\n'\n",
                "while IFS= read -r line; do\n",
                "  printf 'ECHO:%s\\n' \"$line\"\n",
                "done\n",
            ),
            pid_file = pid_file.display(),
        );
        std::fs::write(&echo_helper, &echo_helper_script).expect("write echo helper");
        std::fs::set_permissions(&echo_helper, std::fs::Permissions::from_mode(0o755))
            .expect("chmod echo helper");

        let stream = spawn_ssh_exec_stream(
            fake_ssh.as_os_str(),
            "demo-host",
            &format!("exec '{}'", echo_helper.display()),
        )
        .await
        .expect("spawn duplex exec stream");

        let (reader, mut writer, stderr_handle) = stream.into_split();
        let mut lines = BufReader::new(reader).lines();

        let ready = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
            .await
            .expect("ready line timeout")
            .expect("read ready line")
            .expect("ready line present");
        assert_eq!(ready, "READY");

        writer.write_all(b"hello-duplex\n").await.expect("write");
        writer.flush().await.expect("flush");
        let echoed = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
            .await
            .expect("echo line timeout")
            .expect("read echo line")
            .expect("echo line present");
        assert_eq!(echoed, "ECHO:hello-duplex");

        // Verify ssh argv matched the `-T -o BatchMode=yes -o StdinNull=no <alias> /bin/sh -s` contract.
        assert_eq!(
            std::fs::read_to_string(&argv_log).unwrap(),
            "-T\n-o\nBatchMode=yes\n-o\nStdinNull=no\ndemo-host\n/bin/sh\n-s\n"
        );

        // Give stderr task a moment to drain and verify stderr is capped at MAX_SSH_STREAM_STDERR_BYTES.
        tokio::time::sleep(Duration::from_millis(50)).await;
        let stderr_snap = stderr_handle.snapshot();
        assert_eq!(stderr_snap.len(), MAX_SSH_STREAM_STDERR_BYTES);

        let child_pid: i32 = std::fs::read_to_string(&pid_file)
            .expect("read child pid")
            .trim()
            .parse()
            .expect("parse child pid");

        // Dropping both halves must terminate the child cleanly.
        drop(writer);
        drop(lines);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            let alive = unsafe { libc::kill(child_pid, 0) } == 0;
            if !alive {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "child pid {child_pid} still alive after dropping SshExecStream"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn resume_session_with_ownership_requires_confirmed_stopped_and_launch_token_proof() {
        let config = SshHostConfig {
            alias: "devbox".to_string(),
            data_path: None,
            polytoken_bin: None,
            config_path: None,
        };

        // Case 1: Stopped session revived by continue with pre_alive=0 + verified launch token
        // and owned PID -> Polytome-owned.
        let runner = Arc::new(MockSshRunner::new());
        let mut stopped = MockRemoteSession::new("sess-stopped", "/srv/app", 4100, "tok-1");
        stopped.pid = 1111;
        stopped.pid_alive = false;
        runner.add_session("devbox", stopped);
        runner.set_continue_session_revive(
            "devbox",
            "sess-stopped",
            2222,
            4200,
            "session_id=sess-stopped\npid=2222\nport=4200\nPT_LAUNCH_VERDICT_{NONCE} pre_alive=0 match=1 pid=2222\n",
        );
        let provider = SshHostProvider::new(config.clone(), runner);
        let resumed = provider
            .resume_session_with_ownership("sess-stopped")
            .await
            .expect("resume stopped session");
        assert!(
            resumed.launched_by_polytome,
            "launch-token-verified launch from confirmed-stopped state must be Polytome-owned"
        );
        assert_eq!(
            resumed.session.record.as_ref().and_then(|r| r.pid),
            Some(2222)
        );
        assert_eq!(resumed.session.port(), Some(4200));

        // Case 2: Already-live remote session -> must stay manual-only.
        let runner = Arc::new(MockSshRunner::new());
        let mut live = MockRemoteSession::new("sess-live", "/srv/app", 4101, "tok-2");
        live.pid = 3333;
        live.pid_alive = true;
        runner.add_session("devbox", live);
        runner.set_continue_session_stdout(
            "devbox",
            "session_id=sess-live\npid=3333\nport=4101\nPT_LAUNCH_VERDICT_{NONCE} pre_alive=1 match=0 pid=\n",
        );
        let provider = SshHostProvider::new(config.clone(), runner);
        let resumed = provider
            .resume_session_with_ownership("sess-live")
            .await
            .expect("resume already-live session");
        assert!(
            !resumed.launched_by_polytome,
            "already-live external SSH session must stay manual-only"
        );

        // Case 3: Stopped during pre-check, but remote shell observed pre_alive=1 -> manual-only.
        let runner = Arc::new(MockSshRunner::new());
        let mut raced = MockRemoteSession::new("sess-raced", "/srv/app", 4102, "tok-3");
        raced.pid = 4444;
        raced.pid_alive = false;
        runner.add_session("devbox", raced);
        runner.set_continue_session_revive(
            "devbox",
            "sess-raced",
            5555,
            4202,
            "session_id=sess-raced\npid=5555\nport=4202\nPT_LAUNCH_VERDICT_{NONCE} pre_alive=1 match=0 pid=\n",
        );
        let provider = SshHostProvider::new(config.clone(), runner);
        let resumed = provider
            .resume_session_with_ownership("sess-raced")
            .await
            .expect("resume raced session");
        assert!(
            !resumed.launched_by_polytome,
            "pre_alive=1 race must stay manual-only"
        );

        // Case 4: Concurrent external revive AFTER kill -0 reported pre_alive=0 and BEFORE
        // continue resolved it. `continue` reuses the already-running external daemon and even
        // prints its matching pid/port, but the external process does not carry PT_LAUNCH_TOKEN
        // (match=0) -> must fail closed as manual-only.
        let runner = Arc::new(MockSshRunner::new());
        let mut ext_race = MockRemoteSession::new("sess-ext-race", "/srv/app", 4103, "tok-4");
        ext_race.pid = 6666;
        ext_race.pid_alive = false;
        runner.add_session("devbox", ext_race);
        runner.set_continue_session_revive(
            "devbox",
            "sess-ext-race",
            7777,
            4203,
            "session_id=sess-ext-race\npid=7777\nport=4203\nPT_LAUNCH_VERDICT_{NONCE} pre_alive=0 match=0 pid=\n",
        );
        let provider = SshHostProvider::new(config.clone(), runner);
        let resumed = provider
            .resume_session_with_ownership("sess-ext-race")
            .await
            .expect("resume concurrently externally revived session");
        assert!(
            !resumed.launched_by_polytome,
            "concurrent external revive with matching pid/port but match=0 must stay manual-only"
        );

        // Case 5: Missing verdict line -> must fail closed even if legacy markers are present.
        let runner = Arc::new(MockSshRunner::new());
        let mut missing_pre = MockRemoteSession::new("sess-missing-pre", "/srv/app", 4104, "tok-5");
        missing_pre.pid = 8100;
        missing_pre.pid_alive = false;
        runner.add_session("devbox", missing_pre);
        runner.set_continue_session_revive(
            "devbox",
            "sess-missing-pre",
            8101,
            4204,
            "PT_PRE_ALIVE=0\nsession_id=sess-missing-pre\npid=8101\nport=4204\nPT_LAUNCH_TOKEN_MATCH=1\nPT_LAUNCH_OWNED_PID=8101\n",
        );
        let provider = SshHostProvider::new(config.clone(), runner);
        let resumed = provider
            .resume_session_with_ownership("sess-missing-pre")
            .await
            .expect("resume with missing verdict");
        assert!(
            !resumed.launched_by_polytome,
            "missing verdict trailer must fail closed as manual-only"
        );

        // Case 6: Malformed pre_alive in verdict -> must fail closed even if match=1 & pid match.
        let runner = Arc::new(MockSshRunner::new());
        let mut bad_pre = MockRemoteSession::new("sess-bad-pre", "/srv/app", 4105, "tok-6");
        bad_pre.pid = 8200;
        bad_pre.pid_alive = false;
        runner.add_session("devbox", bad_pre);
        runner.set_continue_session_revive(
            "devbox",
            "sess-bad-pre",
            8201,
            4205,
            "session_id=sess-bad-pre\npid=8201\nport=4205\nPT_LAUNCH_VERDICT_{NONCE} pre_alive=unknown match=1 pid=8201\n",
        );
        let provider = SshHostProvider::new(config.clone(), runner);
        let resumed = provider
            .resume_session_with_ownership("sess-bad-pre")
            .await
            .expect("resume with malformed verdict");
        assert!(
            !resumed.launched_by_polytome,
            "malformed verdict pre_alive must fail closed as manual-only"
        );

        // Case 7: Endpoint metadata only (no verdict) -> manual-only.
        let runner = Arc::new(MockSshRunner::new());
        let mut no_proof = MockRemoteSession::new("sess-no-proof", "/srv/app", 4106, "tok-7");
        no_proof.pid = 8300;
        no_proof.pid_alive = false;
        runner.add_session("devbox", no_proof);
        runner.set_continue_session_revive(
            "devbox",
            "sess-no-proof",
            8301,
            4206,
            "session_id=sess-no-proof\npid=8301\nport=4206\n",
        );
        let provider = SshHostProvider::new(config.clone(), runner);
        let resumed = provider
            .resume_session_with_ownership("sess-no-proof")
            .await
            .expect("resume without launch token proof");
        assert!(
            !resumed.launched_by_polytome,
            "endpoint metadata matching alone without verdict must stay manual-only"
        );

        // Case 8: Mismatched owned PID in verdict vs discovered PID -> manual-only.
        let runner = Arc::new(MockSshRunner::new());
        let mut mismatch = MockRemoteSession::new("sess-mismatch", "/srv/app", 4107, "tok-8");
        mismatch.pid = 8888;
        mismatch.pid_alive = false;
        runner.add_session("devbox", mismatch);
        runner.set_continue_session_revive(
            "devbox",
            "sess-mismatch",
            9999,
            4207,
            "session_id=sess-mismatch\npid=9999\nport=4207\nPT_LAUNCH_VERDICT_{NONCE} pre_alive=0 match=1 pid=9998\n",
        );
        let provider = SshHostProvider::new(config.clone(), runner);
        let resumed = provider
            .resume_session_with_ownership("sess-mismatch")
            .await
            .expect("resume mismatched owned PID");
        assert!(
            !resumed.launched_by_polytome,
            "mismatched owned PID vs discovered daemon PID must stay manual-only"
        );

        // Case 9: Spoofed earlier PT_LAUNCH_TOKEN_MATCH=1 PT_LAUNCH_OWNED_PID=... printed by
        // a CLI wrapper before the shell's final negative verdict -> must stay manual-only.
        let runner = Arc::new(MockSshRunner::new());
        let mut spoofed = MockRemoteSession::new("sess-spoofed", "/srv/app", 4108, "tok-9");
        spoofed.pid = 8900;
        spoofed.pid_alive = false;
        runner.add_session("devbox", spoofed);
        runner.set_continue_session_revive(
            "devbox",
            "sess-spoofed",
            9911,
            4208,
            "PT_PRE_ALIVE=0\nPT_LAUNCH_TOKEN_MATCH=1 PT_LAUNCH_OWNED_PID=9911\nsession_id=sess-spoofed\npid=9911\nport=4208\nPT_LAUNCH_VERDICT_{NONCE} pre_alive=0 match=0 pid=\n",
        );
        let provider = SshHostProvider::new(config.clone(), runner);
        let resumed = provider
            .resume_session_with_ownership("sess-spoofed")
            .await
            .expect("resume with spoofed earlier positive markers");
        assert!(
            !resumed.launched_by_polytome,
            "earlier spoofed PT_LAUNCH_TOKEN_MATCH=1 must be ignored in favor of anchored final verdict"
        );

        // Case 10: Duplicate/conflicting verdict lines -> must fail closed.
        let runner = Arc::new(MockSshRunner::new());
        let mut dup = MockRemoteSession::new("sess-dup", "/srv/app", 4109, "tok-10");
        dup.pid = 8910;
        dup.pid_alive = false;
        runner.add_session("devbox", dup);
        runner.set_continue_session_revive(
            "devbox",
            "sess-dup",
            9922,
            4209,
            "session_id=sess-dup\npid=9922\nport=4209\nPT_LAUNCH_VERDICT_{NONCE} pre_alive=0 match=1 pid=9922\nPT_LAUNCH_VERDICT_{NONCE} pre_alive=0 match=0 pid=\n",
        );
        let provider = SshHostProvider::new(config.clone(), runner);
        let resumed = provider
            .resume_session_with_ownership("sess-dup")
            .await
            .expect("resume with duplicate verdict lines");
        assert!(
            !resumed.launched_by_polytome,
            "duplicate/conflicting verdict lines must fail closed as manual-only"
        );

        // Case 11: Verdict with wrong nonce -> must fail closed.
        let runner = Arc::new(MockSshRunner::new());
        let mut wrong_nonce = MockRemoteSession::new("sess-wrong-nonce", "/srv/app", 4110, "tok-11");
        wrong_nonce.pid = 8920;
        wrong_nonce.pid_alive = false;
        runner.add_session("devbox", wrong_nonce);
        runner.set_continue_session_revive(
            "devbox",
            "sess-wrong-nonce",
            9933,
            4210,
            "session_id=sess-wrong-nonce\npid=9933\nport=4210\nPT_LAUNCH_VERDICT_deadbeef pre_alive=0 match=1 pid=9933\n",
        );
        let provider = SshHostProvider::new(config, runner);
        let resumed = provider
            .resume_session_with_ownership("sess-wrong-nonce")
            .await
            .expect("resume with wrong nonce");
        assert!(
            !resumed.launched_by_polytome,
            "verdict with wrong nonce must fail closed as manual-only"
        );
    }
}

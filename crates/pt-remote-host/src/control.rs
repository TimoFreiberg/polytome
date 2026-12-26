use anyhow::{anyhow, bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

pub const CONTROL_SOCK: &str = "control.sock";
const MAX_CONTROL_LINE: u64 = 16 * 1024;

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum ControlRequest {
    Pair,
    Status,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct HostStatus {
    pub public_origin: String,
    pub artifact_origin: String,
    pub allow_tailscale_user: String,
    pub port: u16,
    pub artifact_port: u16,
    pub paired_devices: usize,
    pub version: String,
    pub pid: u32,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ControlResponse {
    Pair { url: String },
    Status(HostStatus),
    Error { message: String },
}

pub enum StatusQuery {
    Running(HostStatus),
    Stopped,
}

pub struct ControlTarget {
    pub public_origin: String,
    pub artifact_origin: String,
    pub allow_tailscale_user: String,
    pub port: u16,
    pub artifact_port: u16,
    pub devices: Arc<crate::auth::Devices>,
}

pub fn socket_path(state_dir: &Path) -> PathBuf {
    state_dir.join(CONTROL_SOCK)
}

#[cfg(unix)]
pub struct ControlGuard {
    path: PathBuf,
    inode: (u64, u64),
    task: tokio::task::JoinHandle<()>,
}

#[cfg(unix)]
impl Drop for ControlGuard {
    fn drop(&mut self) {
        use std::os::unix::fs::MetadataExt;
        self.task.abort();
        if let Ok(meta) = std::fs::symlink_metadata(&self.path) {
            if (meta.dev(), meta.ino()) == self.inode {
                let _ = std::fs::remove_file(&self.path);
            }
        }
    }
}

#[cfg(unix)]
pub fn start_server(state_dir: &Path, target: Arc<ControlTarget>) -> Result<ControlGuard> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
    use tokio::net::UnixListener;

    let path = socket_path(state_dir);
    if let Ok(meta) = std::fs::symlink_metadata(&path) {
        ensure!(
            meta.file_type().is_socket(),
            "Refusing to remove non-socket at {}",
            path.display()
        );
        std::fs::remove_file(&path)
            .with_context(|| format!("Failed to remove stale socket {}", path.display()))?;
    }

    let listener = UnixListener::bind(&path)
        .with_context(|| format!("Failed to bind control socket {}", path.display()))?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
        .with_context(|| format!("Failed to chmod {}", path.display()))?;
    let meta = std::fs::symlink_metadata(&path)
        .with_context(|| format!("Failed to stat {}", path.display()))?;
    let inode = (meta.dev(), meta.ino());

    let task = tokio::spawn(async move {
        loop {
            let stream = match listener.accept().await {
                Ok((stream, _)) => stream,
                Err(err) => {
                    eprintln!("pt-remote-host: control socket accept error: {err}");
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
            };
            let target = target.clone();
            tokio::spawn(async move {
                let (reader, mut writer) = stream.into_split();
                let mut line = String::new();
                let mut buf = BufReader::new(reader.take(MAX_CONTROL_LINE));
                let read_res =
                    tokio::time::timeout(Duration::from_secs(5), buf.read_line(&mut line)).await;
                if !matches!(read_res, Ok(Ok(n)) if n > 0) {
                    return;
                }
                let resp = match serde_json::from_str::<ControlRequest>(line.trim()) {
                    Ok(ControlRequest::Pair) => {
                        let token = target.devices.mint_pairing();
                        ControlResponse::Pair {
                            url: format!("{}/pair?token={token}", target.public_origin),
                        }
                    }
                    Ok(ControlRequest::Status) => ControlResponse::Status(HostStatus {
                        public_origin: target.public_origin.clone(),
                        artifact_origin: target.artifact_origin.clone(),
                        allow_tailscale_user: target.allow_tailscale_user.clone(),
                        port: target.port,
                        artifact_port: target.artifact_port,
                        paired_devices: target.devices.paired_count(),
                        version: env!("CARGO_PKG_VERSION").to_string(),
                        pid: std::process::id(),
                    }),
                    Err(e) => ControlResponse::Error {
                        message: format!("Invalid control request: {e}"),
                    },
                };
                if let Ok(encoded) = serde_json::to_string(&resp) {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(5),
                        writer.write_all(format!("{encoded}\n").as_bytes()),
                    )
                    .await;
                }
            });
        }
    });

    Ok(ControlGuard { path, inode, task })
}

#[cfg(unix)]
enum SendError {
    Unavailable(anyhow::Error),
    Other(anyhow::Error),
}

#[cfg(unix)]
async fn send_once(
    state_dir: &Path,
    req: &ControlRequest,
    timeout: Duration,
) -> std::result::Result<ControlResponse, SendError> {
    use tokio::net::UnixStream;

    let path = socket_path(state_dir);
    let fut = async {
        let mut stream = match UnixStream::connect(&path).await {
            Ok(s) => s,
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
                ) =>
            {
                return Err(SendError::Unavailable(anyhow!(
                    "Could not connect to running pt-remote-host at {}: {e}",
                    path.display()
                )));
            }
            Err(e) => {
                return Err(SendError::Other(anyhow!(
                    "Control socket error at {}: {e}",
                    path.display()
                )));
            }
        };
        let encoded = serde_json::to_string(req).map_err(|e| SendError::Other(e.into()))?;
        stream
            .write_all(format!("{encoded}\n").as_bytes())
            .await
            .map_err(|e| SendError::Other(e.into()))?;
        stream.shutdown().await.map_err(|e| SendError::Other(e.into()))?;

        let mut line = String::new();
        let mut reader = BufReader::new(stream.take(MAX_CONTROL_LINE));
        reader
            .read_line(&mut line)
            .await
            .map_err(|e| SendError::Other(e.into()))?;
        serde_json::from_str::<ControlResponse>(line.trim())
            .context("Failed to parse control socket response")
            .map_err(SendError::Other)
    };

    match tokio::time::timeout(timeout, fut).await {
        Ok(res) => res,
        Err(_) => Err(SendError::Other(anyhow!(
            "Timed out waiting for control socket at {}",
            path.display()
        ))),
    }
}

#[cfg(unix)]
pub async fn request_with_retry(
    state_dir: &Path,
    req: &ControlRequest,
    timeout: Duration,
) -> Result<ControlResponse> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            bail!(
                "Timed out waiting for pt-remote-host at {}",
                socket_path(state_dir).display()
            );
        }
        match send_once(state_dir, req, remaining).await {
            Ok(resp) => return Ok(resp),
            Err(SendError::Unavailable(err)) => {
                if tokio::time::Instant::now() >= deadline {
                    return Err(err);
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
            Err(SendError::Other(err)) => return Err(err),
        }
    }
}

#[cfg(unix)]
pub async fn request_pair(state_dir: &Path, timeout: Duration) -> Result<String> {
    match request_with_retry(state_dir, &ControlRequest::Pair, timeout).await? {
        ControlResponse::Pair { url } => Ok(url),
        ControlResponse::Error { message } => Err(anyhow!(message)),
        _ => Err(anyhow!("Unexpected control socket response")),
    }
}

#[cfg(unix)]
pub async fn request_status_with_retry(
    state_dir: &Path,
    timeout: Duration,
) -> Result<HostStatus> {
    match request_with_retry(state_dir, &ControlRequest::Status, timeout).await? {
        ControlResponse::Status(status) => Ok(status),
        ControlResponse::Error { message } => Err(anyhow!(message)),
        _ => Err(anyhow!("Unexpected control socket response")),
    }
}

#[cfg(unix)]
pub async fn query_status(state_dir: &Path) -> Result<StatusQuery> {
    match send_once(state_dir, &ControlRequest::Status, Duration::from_secs(2)).await {
        Ok(ControlResponse::Status(status)) => Ok(StatusQuery::Running(status)),
        Ok(ControlResponse::Error { message }) => Err(anyhow!(message)),
        Ok(_) => Err(anyhow!("Unexpected control socket response")),
        Err(SendError::Unavailable(_)) => Ok(StatusQuery::Stopped),
        Err(SendError::Other(err)) => Err(err),
    }
}

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

pub const CONTROL_SOCK: &str = "control.sock";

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
    task: tokio::task::JoinHandle<()>,
}

#[cfg(unix)]
impl Drop for ControlGuard {
    fn drop(&mut self) {
        self.task.abort();
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(unix)]
pub fn start_server(state_dir: &Path, target: Arc<ControlTarget>) -> Result<ControlGuard> {
    use std::os::unix::fs::PermissionsExt;
    use tokio::net::UnixListener;

    let path = socket_path(state_dir);
    let _ = std::fs::remove_file(&path);
    let listener = UnixListener::bind(&path)
        .with_context(|| format!("Failed to bind control socket {}", path.display()))?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
        .with_context(|| format!("Failed to chmod {}", path.display()))?;

    let task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let target = target.clone();
            tokio::spawn(async move {
                let (reader, mut writer) = stream.into_split();
                let mut line = String::new();
                let mut buf = BufReader::new(reader);
                if buf.read_line(&mut line).await.is_err() {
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
                    let _ = writer.write_all(format!("{encoded}\n").as_bytes()).await;
                }
            });
        }
    });

    Ok(ControlGuard { path, task })
}

#[cfg(unix)]
async fn send_once(state_dir: &Path, req: &ControlRequest) -> Result<ControlResponse> {
    use tokio::net::UnixStream;

    let path = socket_path(state_dir);
    let mut stream = UnixStream::connect(&path).await.with_context(|| {
        format!(
            "Could not connect to running pt-remote-host at {}",
            path.display()
        )
    })?;
    let encoded = serde_json::to_string(req)?;
    stream.write_all(format!("{encoded}\n").as_bytes()).await?;
    stream.shutdown().await?;

    let mut line = String::new();
    let mut reader = BufReader::new(stream);
    reader.read_line(&mut line).await?;
    serde_json::from_str::<ControlResponse>(line.trim())
        .context("Failed to parse control socket response")
}

#[cfg(unix)]
pub async fn request_with_retry(
    state_dir: &Path,
    req: &ControlRequest,
    timeout: Duration,
) -> Result<ControlResponse> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        match send_once(state_dir, req).await {
            Ok(resp) => return Ok(resp),
            Err(err) => {
                if tokio::time::Instant::now() >= deadline {
                    return Err(err);
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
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
pub async fn request_status(state_dir: &Path) -> Result<HostStatus> {
    match send_once(state_dir, &ControlRequest::Status).await? {
        ControlResponse::Status(status) => Ok(status),
        ControlResponse::Error { message } => Err(anyhow!(message)),
        _ => Err(anyhow!("Unexpected control socket response")),
    }
}

//! Per-host SSH helper lifecycle manager (`HelperManager`).
//!
//! Lazily spawns and caches one [`HelperClient`] per SSH `host_id` (e.g. `"ssh:devbox"`),
//! shared across all sessions on that host. Designed as the single registry for H4
//! (install/update UI), H5 (files & transcript links), and H6–H11 (watching, PTYs,
//! artifacts/export, attachments, prompt history, config auto-reload).

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};

use pt_bridge::SshHostConfig;
use pt_fleet::{FleetError, HostFsError, SshRunner};
use pt_host::{
    ControlResponse, HelperClient, HelperClientError, ProtocolError, HELPER_PROTOCOL_VERSION,
};
use thiserror::Error;
use tokio::sync::Mutex as AsyncMutex;

const HELPER_MISSING_MARKER: &str = "PT-SSH-HELPER-MISSING";

/// Remote environment metadata returned by the helper's `Hello` handshake.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteHelperEnvInfo {
    pub protocol_version: u32,
    pub pid: u32,
    pub os: String,
    pub arch: String,
    pub home_dir: Option<String>,
    pub config_root: Option<String>,
}

/// Errors returned when obtaining or launching a per-host [`HelperClient`].
#[derive(Debug, Error)]
pub enum HelperConnectError {
    #[error("SSH host is not configured ({0})")]
    UnconfiguredHost(String),
    #[error("SSH helper is not installed on {0}")]
    NotInstalled(String),
    #[error("SSH helper protocol mismatch on {host_id}: expected v{expected}, got v{actual}")]
    ProtocolMismatch {
        host_id: String,
        expected: u32,
        actual: u32,
    },
    #[error("SSH duplex exec stream is not supported for {0}")]
    UnsupportedTransport(String),
    #[error("failed to connect to SSH helper on {host_id}: {message}")]
    Transport { host_id: String, message: String },
}

impl HelperConnectError {
    /// Convert a helper connection error into a [`HostFsError`].
    ///
    /// Missing/outdated/unconfigured helpers degrade cleanly to
    /// [`HostFsError::UnsupportedRemote`] so agentless hosts keep working.
    pub fn into_host_fs_error(self) -> HostFsError {
        match self {
            Self::UnconfiguredHost(host_id)
            | Self::NotInstalled(host_id)
            | Self::UnsupportedTransport(host_id) => HostFsError::UnsupportedRemote(host_id),
            Self::ProtocolMismatch { host_id, .. } => HostFsError::UnsupportedRemote(host_id),
            Self::Transport { host_id, message } => {
                HostFsError::Io(std::io::Error::other(format!(
                    "SSH helper transport error on {host_id}: {message}"
                )))
            }
        }
    }
}

#[derive(Default)]
struct HostHelperSlot {
    client: Option<HelperClient>,
    env_info: Option<RemoteHelperEnvInfo>,
}

/// Per-host registry managing lazy connections to `pt-ssh-helper --stdio`.
pub(crate) struct HelperManager {
    ssh_runner: Arc<dyn SshRunner>,
    slots: StdMutex<HashMap<String, Arc<AsyncMutex<HostHelperSlot>>>>,
}

impl HelperManager {
    pub(crate) fn new(ssh_runner: Arc<dyn SshRunner>) -> Self {
        Self {
            ssh_runner,
            slots: StdMutex::new(HashMap::new()),
        }
    }

    fn slot_for(&self, host_id: &str) -> Arc<AsyncMutex<HostHelperSlot>> {
        let mut slots = self
            .slots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(
            slots
                .entry(host_id.to_string())
                .or_insert_with(|| Arc::new(AsyncMutex::new(HostHelperSlot::default()))),
        )
    }

    /// Return the active [`HelperClient`] for `host_id`, lazily spawning `pt-ssh-helper`
    /// over `SshRunner::spawn_exec_stream` if needed.
    pub(crate) async fn get_or_connect(
        &self,
        host_id: &str,
        config: Option<&SshHostConfig>,
    ) -> Result<HelperClient, HelperConnectError> {
        let slot_lock = self.slot_for(host_id);
        let mut slot = slot_lock.lock().await;

        if let Some(existing) = slot.client.as_ref() {
            if !existing.is_closed() {
                return Ok(existing.clone());
            }
            slot.client = None;
            slot.env_info = None;
        }

        let Some(cfg) = config else {
            return Err(HelperConnectError::UnconfiguredHost(host_id.to_string()));
        };

        let script = helper_launch_script();
        let stream = self
            .ssh_runner
            .spawn_exec_stream(&cfg.alias, &script)
            .await
            .map_err(|err| match err {
                FleetError::Ssh(msg) if msg.contains("duplex exec stream not supported") => {
                    HelperConnectError::UnsupportedTransport(host_id.to_string())
                }
                other => HelperConnectError::Transport {
                    host_id: host_id.to_string(),
                    message: other.to_string(),
                },
            })?;

        let (reader, writer, stderr) = stream.into_split();
        let client = HelperClient::connect(reader, writer)
            .await
            .map_err(|err| match err {
                HelperClientError::ProtocolMismatch { expected, actual } => {
                    HelperConnectError::ProtocolMismatch {
                        host_id: host_id.to_string(),
                        expected,
                        actual,
                    }
                }
                HelperClientError::Protocol(ProtocolError::UnexpectedEofBeforeReady { .. }) => {
                    let stderr_text = stderr.snapshot();
                    if stderr_text.contains(HELPER_MISSING_MARKER) {
                        HelperConnectError::NotInstalled(host_id.to_string())
                    } else {
                        HelperConnectError::Transport {
                            host_id: host_id.to_string(),
                            message: if stderr_text.trim().is_empty() {
                                "helper exited before ready marker".to_string()
                            } else {
                                format!("helper exited before ready marker: {}", stderr_text.trim())
                            },
                        }
                    }
                }
                other => HelperConnectError::Transport {
                    host_id: host_id.to_string(),
                    message: other.to_string(),
                },
            })?;

        let hello_resp = client
            .hello(None)
            .await
            .map_err(|err| HelperConnectError::Transport {
                host_id: host_id.to_string(),
                message: format!("hello handshake failed: {err}"),
            })?;

        let env_info = match hello_resp {
            ControlResponse::Hello {
                protocol_version,
                pid,
                os,
                arch,
                home_dir,
                config_root,
            } => RemoteHelperEnvInfo {
                protocol_version,
                pid,
                os,
                arch,
                home_dir,
                config_root,
            },
            _ => {
                return Err(HelperConnectError::Transport {
                    host_id: host_id.to_string(),
                    message: "unexpected response to Hello handshake".to_string(),
                });
            }
        };

        slot.client = Some(client.clone());
        slot.env_info = Some(env_info);
        Ok(client)
    }

    /// Return the cached [`RemoteHelperEnvInfo`] for `host_id`, if connected.
    #[allow(dead_code)]
    pub(crate) async fn env_info(&self, host_id: &str) -> Option<RemoteHelperEnvInfo> {
        let slot_lock = self.slot_for(host_id);
        let slot = slot_lock.lock().await;
        if slot.client.as_ref().is_some_and(|c| !c.is_closed()) {
            slot.env_info.clone()
        } else {
            None
        }
    }

    /// Register an already-connected [`HelperClient`] for `host_id` (used after one-click
    /// install/update in H4 or in tests).
    #[allow(dead_code)]
    pub(crate) async fn register_client(
        &self,
        host_id: &str,
        client: HelperClient,
        env_info: Option<RemoteHelperEnvInfo>,
    ) {
        let slot_lock = self.slot_for(host_id);
        let mut slot = slot_lock.lock().await;
        slot.client = Some(client);
        slot.env_info = env_info;
    }

    /// Close and clear any cached helper connection for `host_id`.
    #[allow(dead_code)]
    pub(crate) async fn disconnect(&self, host_id: &str) {
        let slot_lock = self.slot_for(host_id);
        let mut slot = slot_lock.lock().await;
        if let Some(client) = slot.client.take() {
            client.close();
        }
        slot.env_info = None;
    }
}

/// POSIX `/bin/sh` launch script sent over `ssh -T ... /bin/sh -s`.
///
/// Picks the newest executable matching `~/.local/lib/polytome/pt-ssh-helper-<proto>-*`
/// (or `~/.local/lib/polytome/pt-ssh-helper`), then `exec`s it with `--stdio`.
/// Emits `PT-SSH-HELPER-MISSING` on stderr and exits 127 when not installed.
pub(crate) fn helper_launch_script() -> String {
    format!(
        "dir=\"$HOME/.local/lib/polytome\"\n\
         helper=\"\"\n\
         for candidate in \"$dir\"/pt-ssh-helper-{HELPER_PROTOCOL_VERSION}-* \"$dir/pt-ssh-helper\"; do\n\
           if [ -f \"$candidate\" ] && [ -x \"$candidate\" ]; then\n\
             if [ -z \"$helper\" ] || [ \"$candidate\" -nt \"$helper\" ]; then\n\
               helper=\"$candidate\"\n\
             fi\n\
           fi\n\
         done\n\
         if [ -z \"$helper\" ]; then\n\
           echo \"{HELPER_MISSING_MARKER}\" >&2\n\
           exit 127\n\
         fi\n\
         exec \"$helper\" --stdio\n"
    )
}

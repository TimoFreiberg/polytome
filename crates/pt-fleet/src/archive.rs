//! Shared two-stage archive risk evaluation and host-verified daemon shutdown.
//!
//! [`crate::FleetManager`] routes through [`execute_archive_decision`], while
//! `pt-core::Core` shares [`terminate_and_verify_daemon`] after accepting an archive
//! optimistically so tests against `pt-fleet` and live RPC calls through `pt-core`
//! exercise the same state machine.

use std::future::Future;
use std::path::Path;
use std::time::{Duration, Instant};

use pt_bridge::{ArchiveRiskSummary, ArchiveStopOutcome};
use pt_client::{ClientError, DaemonClient};
use serde_json::Value;
use tokio::net::TcpStream;

use crate::local::{parse_record_value, SessionRecord};

pub fn job_is_active(status: &str) -> bool {
    matches!(
        status.to_ascii_lowercase().as_str(),
        "running"
            | "queued"
            | "reserved"
            | "pending"
            | "starting"
            | "reconnecting"
            | "in_progress"
            | "stopping"
    )
}

pub fn plural(count: usize) -> &'static str {
    if count == 1 {
        ""
    } else {
        "s"
    }
}

#[cfg(unix)]
pub fn process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if result == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(not(unix))]
pub fn process_alive(pid: u32) -> bool {
    let _ = pid;
    true
}

/// Fast local loopback TCP probe that detects a listening daemon port even when credentials are missing.
pub async fn tcp_port_accepting(port: u16) -> bool {
    if port == 0 {
        return false;
    }
    matches!(
        tokio::time::timeout(
            Duration::from_millis(200),
            TcpStream::connect(("127.0.0.1", port)),
        )
        .await,
        Ok(Ok(_))
    )
}

/// Result of checking whether a daemon process or runtime record still exists on its host
/// independently of authenticated HTTP endpoints.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostDaemonPresence {
    /// Positively verified stopped: no live process, no listening port, and no unverified record.
    ConfirmedAbsent,
    /// Daemon process, listening socket, or active runtime record is still present on the host.
    Present { detail: String },
    /// Host check itself could not complete (e.g. SSH transport down or record lacks PID).
    Unknown { detail: String },
}

/// Inspect local filesystem, kernel PID table, and loopback port to determine whether a local
/// daemon is still present independently of bearer-token HTTP auth.
pub async fn inspect_local_daemon_presence(
    session_dir: Option<&Path>,
    fallback_record: Option<&SessionRecord>,
) -> HostDaemonPresence {
    let disk_record = session_dir.and_then(|dir| {
        std::fs::read_to_string(dir.join("record.json"))
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .map(|value| parse_record_value(&value))
    });

    let effective_record = if session_dir.is_some() {
        disk_record.as_ref().or(fallback_record)
    } else {
        fallback_record
    };

    let pid = disk_record
        .as_ref()
        .and_then(|r| r.pid)
        .or_else(|| effective_record.and_then(|r| r.pid));
    let port = disk_record
        .as_ref()
        .and_then(|r| r.port)
        .or_else(|| effective_record.and_then(|r| r.port));

    if let Some(pid) = pid {
        if process_alive(pid) {
            return HostDaemonPresence::Present {
                detail: format!("local daemon process {pid} is still running"),
            };
        }
    }

    if let Some(port) = port {
        if tcp_port_accepting(port).await {
            return HostDaemonPresence::Present {
                detail: format!("local daemon port {port} is still accepting connections"),
            };
        }
    }

    let record_still_on_disk = session_dir
        .map(|dir| dir.join("record.json").is_file())
        .unwrap_or_else(|| fallback_record.is_some());

    if record_still_on_disk && pid.is_none() {
        return HostDaemonPresence::Unknown {
            detail: "session record.json exists without a verifiable PID".to_string(),
        };
    }

    HostDaemonPresence::ConfirmedAbsent
}

/// Query `/state` and `/jobs` on an authenticated client to compute live active-work risk.
pub async fn query_live_archive_risk(
    client: &DaemonClient,
) -> Result<ArchiveRiskSummary, String> {
    let state = tokio::time::timeout(Duration::from_secs(3), client.get_state())
        .await
        .map_err(|_| "daemon /state query timed out".to_string())?
        .map_err(|err| format!("daemon /state query failed: {err}"))?;
    let jobs = tokio::time::timeout(Duration::from_secs(3), client.get_jobs())
        .await
        .map_err(|_| "daemon /jobs query timed out".to_string())?
        .map_err(|err| format!("daemon /jobs query failed: {err}"))?;

    let mut at_risk_items = Vec::new();
    if state.value.turn_in_flight {
        at_risk_items.push("active turn".to_string());
    }
    let pending = state.value.pending_interrogatives.len();
    if pending > 0 {
        at_risk_items.push(format!(
            "{pending} pending interrogative{}",
            plural(pending)
        ));
    }
    let active_jobs = jobs
        .iter()
        .filter(|job| job_is_active(&job.status) && job.job_kind != "service")
        .count();
    if active_jobs > 0 {
        at_risk_items.push(format!("{active_jobs} running job{}", plural(active_jobs)));
    }
    let active_services = jobs
        .iter()
        .filter(|job| job_is_active(&job.status) && job.job_kind == "service")
        .count();
    if active_services > 0 {
        at_risk_items.push(format!(
            "{active_services} active service{}",
            plural(active_services)
        ));
    }

    Ok(ArchiveRiskSummary {
        requires_double_confirm: !at_risk_items.is_empty(),
        at_risk_items,
    })
}

/// Unified outcome of [`execute_archive_decision`].
#[derive(Debug, Clone)]
pub enum ArchiveDecision {
    /// Session has unconfirmed active work OR is inaccessible while still present/unknown on host.
    /// Must NOT remove the session from the working set.
    RejectUnconfirmed {
        risk: ArchiveRiskSummary,
        discreet_error: Option<String>,
    },
    /// Archive was confirmed, `/terminate` was attempted (if possible), and shutdown could NOT be
    /// verified. Must keep the session visible and retryable in the working set!
    StopNotConfirmed {
        outcome: ArchiveStopOutcome,
        detail: String,
    },
    /// Daemon is positively verified stopped on its host; safe to remove from working set.
    ArchivedStopped,
}

fn inaccessible_risk(reason: &str) -> ArchiveRiskSummary {
    ArchiveRiskSummary {
        requires_double_confirm: true,
        at_risk_items: vec![format!("inaccessible daemon ({reason})")],
    }
}

async fn http_endpoint_alive(client: &DaemonClient) -> bool {
    match tokio::time::timeout(Duration::from_millis(400), client.get_health()).await {
        Ok(Ok(_)) => true,
        Ok(Err(ClientError::Transport(_))) => false,
        // 401/500 or timeout means something is still bound or hung on that endpoint.
        Ok(Err(_)) | Err(_) => true,
    }
}

/// Shared archive evaluation and verified termination state machine.
pub async fn execute_archive_decision<F, Fut>(
    client: Result<Option<&DaemonClient>, String>,
    confirmed_active_work: bool,
    verify_timeout: Duration,
    mut probe_presence: F,
) -> ArchiveDecision
where
    F: FnMut() -> Fut,
    Fut: Future<Output = HostDaemonPresence>,
{
    let usable_client: Result<Option<&DaemonClient>, String> = match client {
        Ok(Some(client)) => match query_live_archive_risk(client).await {
            Ok(risk) => {
                if !confirmed_active_work && risk.requires_double_confirm {
                    return ArchiveDecision::RejectUnconfirmed {
                        risk,
                        discreet_error: None,
                    };
                }
                Ok(Some(client))
            }
            Err(risk_err) => match probe_presence().await {
                HostDaemonPresence::ConfirmedAbsent => return ArchiveDecision::ArchivedStopped,
                HostDaemonPresence::Present { detail } => {
                    let msg = format!("{detail}; {risk_err}");
                    if !confirmed_active_work {
                        return ArchiveDecision::RejectUnconfirmed {
                            risk: inaccessible_risk(&msg),
                            discreet_error: Some(msg),
                        };
                    }
                    Ok(Some(client))
                }
                HostDaemonPresence::Unknown { detail } => {
                    let msg = format!("{detail}; {risk_err}");
                    if !confirmed_active_work {
                        return ArchiveDecision::RejectUnconfirmed {
                            risk: inaccessible_risk(&msg),
                            discreet_error: Some(msg),
                        };
                    }
                    Ok(Some(client))
                }
            },
        },
        Ok(None) => Ok(None),
        Err(connect_err) => Err(connect_err),
    };

    terminate_and_verify_daemon(
        usable_client,
        confirmed_active_work,
        verify_timeout,
        probe_presence,
    )
    .await
}

/// Attempt `/terminate` on an available daemon client and verify on-host shutdown.
///
/// Used directly by `pt-core` after an archive has already been accepted optimistically,
/// and by [`execute_archive_decision`] after risk evaluation so both paths agree on what
/// counts as a verified stop.
pub async fn terminate_and_verify_daemon<F, Fut>(
    client: Result<Option<&DaemonClient>, String>,
    confirmed_active_work: bool,
    verify_timeout: Duration,
    mut probe_presence: F,
) -> ArchiveDecision
where
    F: FnMut() -> Fut,
    Fut: Future<Output = HostDaemonPresence>,
{
    let client = match client {
        Ok(Some(client)) => client,
        Ok(None) => match probe_presence().await {
            HostDaemonPresence::ConfirmedAbsent => return ArchiveDecision::ArchivedStopped,
            HostDaemonPresence::Present { detail } => {
                if !confirmed_active_work {
                    return ArchiveDecision::RejectUnconfirmed {
                        risk: inaccessible_risk(&detail),
                        discreet_error: Some(detail),
                    };
                }
                return ArchiveDecision::StopNotConfirmed {
                    outcome: ArchiveStopOutcome::StopFailed,
                    detail: format!("cannot terminate without daemon credentials/port ({detail})"),
                };
            }
            HostDaemonPresence::Unknown { detail } => {
                if !confirmed_active_work {
                    return ArchiveDecision::RejectUnconfirmed {
                        risk: inaccessible_risk(&detail),
                        discreet_error: Some(detail),
                    };
                }
                return ArchiveDecision::StopNotConfirmed {
                    outcome: ArchiveStopOutcome::StopUncertain,
                    detail,
                };
            }
        },
        Err(connect_err) => match probe_presence().await {
            HostDaemonPresence::ConfirmedAbsent => return ArchiveDecision::ArchivedStopped,
            HostDaemonPresence::Present { detail } => {
                let msg = format!("{detail}; {connect_err}");
                if !confirmed_active_work {
                    return ArchiveDecision::RejectUnconfirmed {
                        risk: inaccessible_risk(&msg),
                        discreet_error: Some(msg),
                    };
                }
                return ArchiveDecision::StopNotConfirmed {
                    outcome: ArchiveStopOutcome::StopFailed,
                    detail: msg,
                };
            }
            HostDaemonPresence::Unknown { detail } => {
                let msg = format!("{detail}; {connect_err}");
                if !confirmed_active_work {
                    return ArchiveDecision::RejectUnconfirmed {
                        risk: inaccessible_risk(&msg),
                        discreet_error: Some(msg),
                    };
                }
                return ArchiveDecision::StopNotConfirmed {
                    outcome: ArchiveStopOutcome::StopUncertain,
                    detail: msg,
                };
            }
        },
    };

    let terminate_error = match tokio::time::timeout(Duration::from_secs(3), client.terminate()).await
    {
        Ok(Ok(_)) => None,
        Ok(Err(err)) => Some(err.to_string()),
        Err(_) => Some("terminate request timed out".to_string()),
    };

    let deadline = Instant::now() + verify_timeout;
    let (last_http_alive, last_presence) = loop {
        let http_alive = http_endpoint_alive(client).await;
        if !http_alive {
            let presence = probe_presence().await;
            if presence == HostDaemonPresence::ConfirmedAbsent {
                return ArchiveDecision::ArchivedStopped;
            }
            if Instant::now() >= deadline {
                break (false, presence);
            }
        } else if Instant::now() >= deadline {
            let presence = probe_presence().await;
            break (true, presence);
        }
        tokio::time::sleep(Duration::from_millis(60)).await;
    };

    let outcome = if last_http_alive {
        ArchiveStopOutcome::StopFailed
    } else {
        ArchiveStopOutcome::StopUncertain
    };

    let base_detail = match last_presence {
        HostDaemonPresence::Present { detail } => {
            if last_http_alive {
                format!("daemon still responds to /health after terminate ({detail})")
            } else {
                format!("daemon /health stopped responding but {detail}")
            }
        }
        HostDaemonPresence::Unknown { detail } => {
            if last_http_alive {
                format!("daemon still responds to /health after terminate ({detail})")
            } else {
                format!("daemon shutdown could not be verified ({detail})")
            }
        }
        HostDaemonPresence::ConfirmedAbsent => {
            "daemon still responds to /health after terminate".to_string()
        }
    };

    let detail = match terminate_error {
        Some(err) => format!("{base_detail}; terminate error: {err}"),
        None => base_detail,
    };

    ArchiveDecision::StopNotConfirmed { outcome, detail }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use pt_client::ZeroizingToken;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_mock_archive_server(jobs_body: &'static str) -> String {
        let sim = pt_sim::SimDaemon::start(pt_sim::SimConfig::default())
            .await
            .expect("start sim for valid /state fixture");
        let sim_client = DaemonClient::new(
            sim.base_url(),
            ZeroizingToken::new(sim.token()),
        );
        let state_snapshot = sim_client
            .get_state()
            .await
            .expect("fetch valid /state from sim")
            .value;
        sim.shutdown().await;
        let state_json = Arc::new(
            serde_json::to_string(&state_snapshot).expect("serialize SessionStateSnapshot"),
        );

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test listener");
        let addr = listener.local_addr().expect("local addr");
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let state_json = state_json.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");
                    let body = if path.starts_with("/state") {
                        state_json.as_str()
                    } else if path.starts_with("/jobs") {
                        jobs_body
                    } else {
                        "{}"
                    };
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn malformed_jobs_envelope_fails_archive_risk_and_triggers_conservative_reject() {
        let base_url = spawn_mock_archive_server(r#"{"unexpected":true}"#).await;
        let client = DaemonClient::new(base_url, ZeroizingToken::new("tok".to_string()));

        let err = query_live_archive_risk(&client)
            .await
            .expect_err("malformed /jobs envelope must fail archive risk query");
        assert!(
            err.contains("daemon /jobs query failed") && err.contains("GET /jobs"),
            "unexpected error: {err}"
        );

        let decision = execute_archive_decision(
            Ok(Some(&client)),
            false,
            Duration::from_millis(100),
            || async {
                HostDaemonPresence::Present {
                    detail: "local daemon process 1234 is still running".to_string(),
                }
            },
        )
        .await;
        match decision {
            ArchiveDecision::RejectUnconfirmed {
                risk,
                discreet_error,
            } => {
                assert!(risk.requires_double_confirm);
                let msg = discreet_error.expect("should surface discreet error");
                assert!(msg.contains("daemon /jobs query failed"), "got: {msg}");
            }
            other => panic!("expected RejectUnconfirmed, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn invalid_job_entry_fails_archive_risk_instead_of_reporting_zero_jobs() {
        let base_url = spawn_mock_archive_server(r#"[{"handle":"job-1"}]"#).await;
        let client = DaemonClient::new(base_url, ZeroizingToken::new("tok".to_string()));

        let err = query_live_archive_risk(&client)
            .await
            .expect_err("job entry missing status must fail archive risk query");
        assert!(
            err.contains("daemon /jobs query failed") && err.contains("GET /jobs[0]"),
            "unexpected error: {err}"
        );
    }
}

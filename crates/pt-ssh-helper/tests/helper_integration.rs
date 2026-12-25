//! End-to-end child-process integration tests spawning the real `pt-ssh-helper` binary.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use pt_fleet::sha256_hex;
use pt_host::{
    format_ready_marker, read_frame, ControlRequest, ControlResponse, FrameKind, HelperClient,
    HelperClientConfig, HelperClientError, HelperEvent, HelperWireError, ProtocolError,
    BULK_CHUNK_BYTES, DEFAULT_STREAM_WINDOW_BYTES, HELPER_PROTOCOL_VERSION, MAX_FRAME_BYTES,
};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

fn helper_bin() -> &'static str {
    env!("CARGO_BIN_EXE_pt-ssh-helper")
}

/// Fixture-owned isolated temporary environment for spawning `pt-ssh-helper` and its PTYs
/// without touching operator `HOME`, `XDG_*`, shell startup files, or prompt history.
struct HelperTestEnv {
    root: PathBuf,
    home: PathBuf,
    xdg_config_home: PathBuf,
    xdg_data_home: PathBuf,
    xdg_state_home: PathBuf,
    xdg_cache_home: PathBuf,
    project_root: PathBuf,
}

impl HelperTestEnv {
    fn new(label: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "pt-ssh-helper-it-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let home = root.join("home");
        let xdg_config_home = root.join("xdg-config");
        let xdg_data_home = root.join("xdg-data");
        let xdg_state_home = root.join("xdg-state");
        let xdg_cache_home = root.join("xdg-cache");
        let project_root = root.join("project");
        for dir in [
            &home,
            &xdg_config_home,
            &xdg_data_home,
            &xdg_state_home,
            &xdg_cache_home,
            &project_root,
        ] {
            std::fs::create_dir_all(dir).expect("create isolated test dir");
        }
        Self {
            root,
            home,
            xdg_config_home,
            xdg_data_home,
            xdg_state_home,
            xdg_cache_home,
            project_root,
        }
    }

    fn helper_command(&self) -> Command {
        let mut cmd = Command::new(helper_bin());
        cmd.env("HOME", &self.home)
            .env("XDG_CONFIG_HOME", &self.xdg_config_home)
            .env("XDG_DATA_HOME", &self.xdg_data_home)
            .env("XDG_STATE_HOME", &self.xdg_state_home)
            .env("XDG_CACHE_HOME", &self.xdg_cache_home)
            .env("SHELL", "/bin/sh")
            .env("ENV", "/dev/null");
        cmd
    }
}

impl Drop for HelperTestEnv {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

async fn spawn_helper_stdio(label: &str) -> (HelperTestEnv, tokio::process::Child, HelperClient) {
    let env = HelperTestEnv::new(label);
    let mut child = env
        .helper_command()
        .arg("--stdio")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn pt-ssh-helper --stdio");

    let stdin = child.stdin.take().expect("helper stdin");
    let stdout = child.stdout.take().expect("helper stdout");
    let client = HelperClient::connect(stdout, stdin)
        .await
        .expect("connect to pt-ssh-helper");
    (env, child, client)
}

#[tokio::test]
async fn protocol_version_cli_flag_matches_constant() {
    let env = HelperTestEnv::new("protocol-version");
    let output = env
        .helper_command()
        .arg("--protocol-version")
        .output()
        .await
        .expect("run --protocol-version");
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), HELPER_PROTOCOL_VERSION.to_string());
}

#[tokio::test]
async fn handshake_tolerates_bounded_login_banner_and_rejects_oversized_or_mismatch() {
    let env = HelperTestEnv::new("handshake");
    // 1. Prepend realistic SSH login-banner noise before the real helper's stdout.
    let mut child = env
        .helper_command()
        .arg("--stdio")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn pt-ssh-helper --stdio");

    let stdin = child.stdin.take().expect("helper stdin");
    let stdout = child.stdout.take().expect("helper stdout");
    let banner = b"Last login: Fri Dec 25 2026 from 10.0.0.1\r\nWelcome to remote devbox!\n";
    let prefixed_stdout = tokio::io::AsyncReadExt::chain(std::io::Cursor::new(&banner[..]), stdout);

    let client = HelperClient::connect(prefixed_stdout, stdin)
        .await
        .expect("handshake should skip bounded login banner");

    let hello = client.hello(None).await.expect("hello rpc");
    match hello {
        ControlResponse::Hello {
            protocol_version,
            pid,
            os,
            arch,
            home_dir,
            ..
        } => {
            assert_eq!(protocol_version, HELPER_PROTOCOL_VERSION);
            assert_eq!(pid, child.id().expect("child pid"));
            assert!(!os.is_empty());
            assert!(!arch.is_empty());
            assert_eq!(home_dir.as_deref(), Some(env.home.to_string_lossy().as_ref()));
        }
        other => panic!("unexpected hello response: {other:?}"),
    }
    assert_eq!(client.ping(12345).await.expect("ping"), 12345);

    drop(client);
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .expect("helper exit timeout")
        .expect("wait helper");
    assert!(status.success(), "helper should exit 0 on stdin EOF");

    // 2. Reject oversized garbage banner cleanly.
    let garbage = vec![b'Z'; 4096];
    let (_tx_sink, rx_sink) = tokio::io::duplex(64);
    let err = HelperClient::connect_with_config(
        std::io::Cursor::new(garbage),
        rx_sink,
        HelperClientConfig {
            max_banner_bytes: 512,
            ..Default::default()
        },
    )
    .await
    .err()
    .expect("oversized garbage banner must fail");
    assert!(
        matches!(
            err,
            HelperClientError::Protocol(ProtocolError::BannerTooLarge { max_bytes: 512 })
        ),
        "unexpected error: {err:?}"
    );

    // 3. Reject protocol version mismatch cleanly with typed ProtocolMismatch.
    let bad_marker = format_ready_marker(HELPER_PROTOCOL_VERSION + 7);
    let (_tx_sink2, rx_sink2) = tokio::io::duplex(64);
    let err = HelperClient::connect(std::io::Cursor::new(bad_marker.into_bytes()), rx_sink2)
        .await
        .err()
        .expect("mismatched protocol version must fail");
    assert!(
        matches!(
            err,
            HelperClientError::ProtocolMismatch {
                expected: HELPER_PROTOCOL_VERSION,
                actual,
            } if actual == HELPER_PROTOCOL_VERSION + 7
        ),
        "unexpected error: {err:?}"
    );
}

#[tokio::test]
async fn concurrent_multiplexed_requests_and_cancellation() {
    let (_env, mut child, client) = spawn_helper_stdio("concurrent").await;

    // Start a long sleep that we will cancel while concurrent requests proceed.
    let slow = client
        .start_request(ControlRequest::Sleep { delay_ms: 15_000 })
        .await
        .expect("start slow sleep");

    // Fire 16 concurrent Echo/Ping requests while the slow request is in flight.
    let mut handles = Vec::new();
    for i in 0..16u64 {
        let c = client.clone();
        handles.push(tokio::spawn(async move {
            let pong = c.ping(i * 10 + 1).await.expect("ping");
            assert_eq!(pong, i * 10 + 1);
            let resp = c
                .request(ControlRequest::Echo {
                    payload: format!("msg-{i}"),
                })
                .await
                .expect("echo");
            match resp {
                ControlResponse::Echo { payload } => assert_eq!(payload, format!("msg-{i}")),
                other => panic!("unexpected echo response: {other:?}"),
            }
        }));
    }
    for h in handles {
        h.await.expect("concurrent rpc task");
    }

    // Cancel the long sleep and verify it returns Cancelled promptly.
    let cancel_start = Instant::now();
    slow.cancel().await.expect("send cancel");
    let cancel_res = tokio::time::timeout(Duration::from_secs(2), slow.wait())
        .await
        .expect("cancelled request should resolve promptly");
    assert!(
        matches!(
            cancel_res,
            Err(HelperClientError::Remote(HelperWireError::Cancelled { .. }))
        ),
        "expected Cancelled error, got: {cancel_res:?}"
    );
    assert!(
        cancel_start.elapsed() < Duration::from_secs(2),
        "cancellation took too long: {:?}",
        cancel_start.elapsed()
    );

    // Connection remains healthy after cancellation.
    assert_eq!(client.ping(999).await.expect("post-cancel ping"), 999);

    drop(client);
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .expect("helper exit timeout")
        .expect("wait helper");
    assert!(status.success());
}

#[tokio::test]
async fn oversized_frame_is_rejected_cleanly() {
    let env = HelperTestEnv::new("oversized");
    let mut child = env
        .helper_command()
        .arg("--stdio")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn pt-ssh-helper --stdio");

    let mut stdin = child.stdin.take().expect("helper stdin");
    let stdout = child.stdout.take().expect("helper stdout");
    let mut reader = tokio::io::BufReader::new(stdout);

    // Consume ready marker first.
    let version = pt_host::read_ready_marker(&mut reader, pt_host::MAX_BANNER_BYTES)
        .await
        .expect("ready marker");
    assert_eq!(version, HELPER_PROTOCOL_VERSION);

    // Send a 13-byte header claiming payload length = MAX_FRAME_BYTES + 1.
    let oversized_len: u32 = (MAX_FRAME_BYTES as u32) + 1;
    let mut header = [0u8; pt_host::FRAME_HEADER_LEN];
    header[0..4].copy_from_slice(&oversized_len.to_be_bytes());
    header[4] = FrameKind::ControlRequest as u8;
    header[5..13].copy_from_slice(&77u64.to_be_bytes());
    stdin.write_all(&header).await.expect("write oversized header");
    stdin.flush().await.expect("flush oversized header");

    // Helper should reply with a ProtocolError ControlError frame and exit cleanly.
    let err_frame = tokio::time::timeout(Duration::from_secs(3), read_frame(&mut reader, MAX_FRAME_BYTES))
        .await
        .expect("read error frame timeout")
        .expect("read error frame")
        .expect("error frame present");
    assert_eq!(err_frame.kind, FrameKind::ControlError);
    let wire_err: HelperWireError =
        serde_json::from_slice(&err_frame.payload).expect("decode wire error");
    assert!(
        matches!(wire_err, HelperWireError::ProtocolError { .. }),
        "expected ProtocolError, got: {wire_err:?}"
    );

    drop(stdin);
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .expect("helper exit timeout")
        .expect("wait helper");
    assert!(status.success(), "helper should exit cleanly on oversized frame");
}

#[cfg(unix)]
#[tokio::test]
async fn stdin_eof_kills_spawned_ptys_and_exits_cleanly_with_zero_orphans() {
    let (env, mut child, client) = spawn_helper_stdio("pty-eof").await;

    let spawned = client
        .request(ControlRequest::PtySpawn {
            session_key: "test-session".to_string(),
            project_root: env.project_root.to_string_lossy().into_owned(),
            cwd: None,
            cols: Some(80),
            rows: Some(24),
        })
        .await
        .expect("spawn pty");

    let pty_pid = match spawned {
        ControlResponse::PtySpawned { pid: Some(pid), .. } => pid as i32,
        other => panic!("expected PtySpawned with pid, got: {other:?}"),
    };

    // Confirm PTY child process is running.
    assert_eq!(
        unsafe { libc::kill(pty_pid, 0) },
        0,
        "spawned PTY pid {pty_pid} should be alive"
    );

    // Close stdin by dropping the client; helper must kill the PTY and exit 0.
    drop(client);
    let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .expect("helper exit timeout")
        .expect("wait helper");
    assert!(status.success(), "helper should exit 0 on stdin EOF, got {status:?}");

    // Verify zero orphan PTY process remains.
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let alive = unsafe { libc::kill(pty_pid, 0) } == 0;
        if !alive {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "PTY child pid {pty_pid} leaked as an orphan after helper stdin EOF"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    drop(env);
}

#[tokio::test]
async fn stream_cancellation_is_isolated_from_requests_and_request_cancel_cleans_up_stream() {
    let (_env, mut child, client) = spawn_helper_stdio("cancel-namespaces").await;

    // 1. Start pending Sleep request (request_id == 1).
    let pending_sleep = client
        .start_request(ControlRequest::Sleep { delay_ms: 350 })
        .await
        .expect("start sleep");
    assert_eq!(pending_sleep.id(), 1);

    // 2. Start a bulk download on stream_id == 1 (colliding numeric ID with pending_sleep!).
    let stream_id = client.allocate_stream_id();
    assert_eq!(stream_id, 1);
    let mut inbound = client.register_inbound_stream(stream_id);
    let dl_resp = client
        .request(ControlRequest::BulkDownloadStart {
            stream_id,
            total_bytes: 4 * 1024 * 1024,
            chunk_bytes: Some(BULK_CHUNK_BYTES as u32),
            pattern_byte: Some(0x33),
        })
        .await
        .expect("start bulk download");
    assert!(matches!(dl_resp, ControlResponse::StreamStarted { stream_id: 1, .. }));

    // Read one chunk, then drop the unfinished InboundStream (sends CancelStream(1)).
    let first_chunk = inbound
        .next_chunk()
        .await
        .expect("first download chunk")
        .expect("chunk present");
    assert!(!first_chunk.is_empty());
    drop(inbound);

    // Dropping stream 1 MUST NOT cancel pending request 1!
    let sleep_res = tokio::time::timeout(Duration::from_secs(3), pending_sleep.wait())
        .await
        .expect("sleep should complete")
        .expect("dropping stream 1 must not cancel request 1");
    assert!(matches!(sleep_res, ControlResponse::Ok));

    // 3. Start an upload request whose request_id differs from its stream_id, then cancel
    //    the request and verify its associated stream is cleaned up on the helper.
    let ul_stream_id = client.allocate_stream_id();
    assert_eq!(ul_stream_id, 2);
    let upload_req = client
        .start_request(ControlRequest::BulkUploadStart {
            stream_id: ul_stream_id,
            expected_bytes: Some(1024 * 1024),
        })
        .await
        .expect("start upload");
    assert_ne!(upload_req.id(), ul_stream_id);

    let mut outbound = client
        .open_outbound_stream(ul_stream_id, DEFAULT_STREAM_WINDOW_BYTES, BULK_CHUNK_BYTES)
        .expect("open outbound stream");
    outbound
        .send_bytes(&vec![0xAA; 4096])
        .await
        .expect("send initial upload chunk");

    upload_req.cancel().await.expect("cancel upload request");
    let cancel_res = tokio::time::timeout(Duration::from_secs(2), upload_req.wait())
        .await
        .expect("cancelled upload resolves promptly");
    assert!(
        matches!(
            cancel_res,
            Err(HelperClientError::Remote(HelperWireError::Cancelled { .. }))
        ),
        "expected Cancelled, got: {cancel_res:?}"
    );
    drop(outbound);

    // Reusing the same stream ID for a fresh upload succeeds cleanly because the cancelled
    // request unregistered its associated stream.
    let payload = vec![0x77u8; 8192];
    let upload_req2 = client
        .start_request(ControlRequest::BulkUploadStart {
            stream_id: ul_stream_id,
            expected_bytes: Some(payload.len() as u64),
        })
        .await
        .expect("start second upload");
    let mut outbound2 = client
        .open_outbound_stream(ul_stream_id, DEFAULT_STREAM_WINDOW_BYTES, BULK_CHUNK_BYTES)
        .expect("open second outbound stream");
    outbound2.send_bytes(&payload).await.expect("send payload");
    outbound2.finish(Vec::new()).expect("finish second upload");

    let resp2 = tokio::time::timeout(Duration::from_secs(3), upload_req2.wait())
        .await
        .expect("second upload timeout")
        .expect("second upload should succeed");
    match resp2 {
        ControlResponse::BulkUploadComplete {
            stream_id,
            bytes_received,
            sha256,
        } => {
            assert_eq!(stream_id, ul_stream_id);
            assert_eq!(bytes_received, payload.len() as u64);
            assert_eq!(sha256, sha256_hex(&payload));
        }
        other => panic!("unexpected upload response: {other:?}"),
    }

    drop(client);
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .expect("helper exit timeout")
        .expect("wait helper");
    assert!(status.success());
}

#[cfg(unix)]
#[tokio::test]
async fn cancelled_pty_spawn_leaves_zero_leaked_ptys() {
    let (env, mut child, client) = spawn_helper_stdio("pty-cancel").await;
    let session_key = "pty-cancel-session";

    for delay_ms in [0u64, 0, 1, 2, 5] {
        let req = client
            .start_request(ControlRequest::PtySpawn {
                session_key: session_key.to_string(),
                project_root: env.project_root.to_string_lossy().into_owned(),
                cwd: None,
                cols: Some(80),
                rows: Some(24),
            })
            .await
            .expect("start PtySpawn");
        if delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        }
        req.cancel().await.expect("cancel PtySpawn");
        match tokio::time::timeout(Duration::from_secs(5), req.wait())
            .await
            .expect("PtySpawn resolve timeout")
        {
            Err(HelperClientError::Remote(HelperWireError::Cancelled { .. })) => {}
            Ok(ControlResponse::PtySpawned { terminal, .. }) => {
                // Spawn beat cancellation cleanly; close it normally.
                client
                    .request(ControlRequest::PtyClose {
                        terminal_id: terminal.terminal_id,
                    })
                    .await
                    .expect("close spawned pty");
            }
            other => panic!("unexpected PtySpawn cancellation outcome: {other:?}"),
        }
    }

    // Wait briefly for any detached cleanup guards to complete and verify zero leaked PTYs.
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let list_resp = client
            .request(ControlRequest::PtyList {
                session_key: session_key.to_string(),
            })
            .await
            .expect("PtyList");
        match list_resp {
            ControlResponse::PtyList { terminals } if terminals.is_empty() => break,
            ControlResponse::PtyList { terminals } => {
                assert!(
                    Instant::now() < deadline,
                    "cancelled PtySpawn leaked live PTYs: {terminals:?}"
                );
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            other => panic!("unexpected PtyList response: {other:?}"),
        }
    }

    drop(client);
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .expect("helper exit timeout")
        .expect("wait helper");
    assert!(status.success());
    drop(env);
}

#[tokio::test]
async fn interactive_rpc_latency_stays_low_during_25mb_bulk_download_and_upload() {
    const TOTAL_BYTES: u64 = 25 * 1024 * 1024;
    let (_env, mut child, client) = spawn_helper_stdio("bulk-25mb").await;

    // --- 1. 25 MB Bulk Download (helper -> client) with concurrent interactive Pings ---
    let dl_stream_id = client.allocate_stream_id();
    let mut inbound = client.register_inbound_stream(dl_stream_id);
    let resp = client
        .request(ControlRequest::BulkDownloadStart {
            stream_id: dl_stream_id,
            total_bytes: TOTAL_BYTES,
            chunk_bytes: Some(BULK_CHUNK_BYTES as u32),
            pattern_byte: Some(0x5A),
        })
        .await
        .expect("start bulk download");
    assert!(matches!(
        resp,
        ControlResponse::StreamStarted { stream_id, .. } if stream_id == dl_stream_id
    ));

    let ping_client = client.clone();
    let dl_ping_task = tokio::spawn(async move {
        let mut max_latency = Duration::ZERO;
        let mut pings = 0usize;
        for nonce in 1..=25u64 {
            let start = Instant::now();
            let got = ping_client.ping(nonce).await.expect("interactive ping during download");
            assert_eq!(got, nonce);
            max_latency = max_latency.max(start.elapsed());
            pings += 1;
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        (pings, max_latency)
    });

    let mut received: u64 = 0;
    while let Some(chunk) = inbound.next_chunk().await.expect("read download chunk") {
        assert!(chunk.iter().all(|&b| b == 0x5A), "corrupted download byte");
        received += chunk.len() as u64;
    }
    assert_eq!(received, TOTAL_BYTES);
    drop(inbound);

    let (dl_pings, dl_max_latency) = dl_ping_task.await.expect("dl ping task");
    assert_eq!(dl_pings, 25);
    assert!(
        dl_max_latency < Duration::from_millis(500),
        "interactive ping during 25 MB download was starved: max latency = {dl_max_latency:?}"
    );

    // --- 2. 25 MB Bulk Upload (client -> helper) with concurrent interactive Pings ---
    let ul_stream_id = client.allocate_stream_id();
    let upload_req = client
        .start_request(ControlRequest::BulkUploadStart {
            stream_id: ul_stream_id,
            expected_bytes: Some(TOTAL_BYTES),
        })
        .await
        .expect("start bulk upload");

    let mut outbound = client
        .open_outbound_stream(ul_stream_id, DEFAULT_STREAM_WINDOW_BYTES, BULK_CHUNK_BYTES)
        .expect("open outbound upload stream");

    let ping_client = client.clone();
    let ul_ping_task = tokio::spawn(async move {
        let mut max_latency = Duration::ZERO;
        let mut pings = 0usize;
        for nonce in 101..=125u64 {
            let start = Instant::now();
            let got = ping_client.ping(nonce).await.expect("interactive ping during upload");
            assert_eq!(got, nonce);
            max_latency = max_latency.max(start.elapsed());
            pings += 1;
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        (pings, max_latency)
    });

    let chunk = vec![0xC3u8; BULK_CHUNK_BYTES];
    let mut remaining = TOTAL_BYTES;
    while remaining > 0 {
        let take = remaining.min(BULK_CHUNK_BYTES as u64) as usize;
        outbound
            .send_bytes(&chunk[..take])
            .await
            .expect("send upload chunk");
        remaining -= take as u64;
    }
    outbound.finish(Vec::new()).expect("finish upload");

    let upload_resp = upload_req.wait().await.expect("upload response");
    let expected_sha = sha256_hex(&vec![0xC3u8; TOTAL_BYTES as usize]);
    match upload_resp {
        ControlResponse::BulkUploadComplete {
            stream_id,
            bytes_received,
            sha256,
        } => {
            assert_eq!(stream_id, ul_stream_id);
            assert_eq!(bytes_received, TOTAL_BYTES);
            assert_eq!(sha256, expected_sha);
        }
        other => panic!("unexpected upload response: {other:?}"),
    }

    let (ul_pings, ul_max_latency) = ul_ping_task.await.expect("ul ping task");
    assert_eq!(ul_pings, 25);
    assert!(
        ul_max_latency < Duration::from_millis(500),
        "interactive ping during 25 MB upload was starved: max latency = {ul_max_latency:?}"
    );

    drop(client);
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .expect("helper exit timeout")
        .expect("wait helper");
    assert!(status.success());
}
#[cfg(unix)]
#[tokio::test]
async fn pty_interactive_echo_resize_exit_and_zero_orphans() {
    let (env, mut child, client) = spawn_helper_stdio("pty-h7-io").await;
    let mut events_rx = client.subscribe_events();

    let spawned = client
        .request(ControlRequest::PtySpawn {
            session_key: "ssh:devbox:h7-io".to_string(),
            project_root: env.project_root.to_string_lossy().into_owned(),
            cwd: None,
            cols: Some(80),
            rows: Some(24),
        })
        .await
        .expect("spawn pty");

    let (terminal, pty_pid) = match spawned {
        ControlResponse::PtySpawned {
            terminal,
            pid: Some(pid),
        } => (terminal, pid as i32),
        other => panic!("expected PtySpawned with pid, got: {other:?}"),
    };
    let tid = terminal.terminal_id.clone();

    // 1. Write interactive command and verify live HelperEvent::PtyOutput streaming.
    client
        .request(ControlRequest::PtyWrite {
            terminal_id: tid.clone(),
            data_base64: BASE64.encode(b"echo H7_ECHO_OK\n"),
        })
        .await
        .expect("pty write echo");

    let mut output = String::new();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !output.contains("H7_ECHO_OK") {
        let remaining = deadline.saturating_duration_since(Instant::now());
        assert!(!remaining.is_zero(), "timed out waiting for echo; output={output:?}");
        if let Ok(HelperEvent::PtyOutput {
            terminal_id,
            data_base64,
            ..
        }) = tokio::time::timeout(remaining, events_rx.recv())
            .await
            .expect("event timeout")
        {
            if terminal_id == tid {
                let bytes = BASE64.decode(&data_base64).expect("decode pty output");
                output.push_str(&String::from_utf8_lossy(&bytes));
            }
        }
    }

    // 2. Resize PTY and verify `stty size` observes the new dimensions + PtyAttach reflects them.
    client
        .request(ControlRequest::PtyResize {
            terminal_id: tid.clone(),
            cols: 132,
            rows: 40,
        })
        .await
        .expect("pty resize");

    let attached = client
        .request(ControlRequest::PtyAttach {
            terminal_id: tid.clone(),
        })
        .await
        .expect("pty attach");
    match attached {
        ControlResponse::PtyAttach(resp) => {
            assert_eq!(resp.terminal.cols, 132);
            assert_eq!(resp.terminal.rows, 40);
            assert!(resp.terminal.alive);
            let sb = String::from_utf8_lossy(&BASE64.decode(&resp.scrollback_base64).unwrap())
                .into_owned();
            assert!(sb.contains("H7_ECHO_OK"), "scrollback missing echo: {sb:?}");
        }
        other => panic!("expected PtyAttach response, got: {other:?}"),
    }

    client
        .request(ControlRequest::PtyWrite {
            terminal_id: tid.clone(),
            data_base64: BASE64.encode(b"stty size\n"),
        })
        .await
        .expect("pty write stty");

    let deadline = Instant::now() + Duration::from_secs(5);
    while !output.contains("40 132") {
        let remaining = deadline.saturating_duration_since(Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for stty size 40 132; output={output:?}"
        );
        if let Ok(HelperEvent::PtyOutput {
            terminal_id,
            data_base64,
            ..
        }) = tokio::time::timeout(remaining, events_rx.recv())
            .await
            .expect("event timeout")
        {
            if terminal_id == tid {
                let bytes = BASE64.decode(&data_base64).expect("decode pty output");
                output.push_str(&String::from_utf8_lossy(&bytes));
            }
        }
    }

    // 3. Exit shell with non-zero code and verify HelperEvent::PtyExit + zero orphan process.
    client
        .request(ControlRequest::PtyWrite {
            terminal_id: tid.clone(),
            data_base64: BASE64.encode(b"exit 7\n"),
        })
        .await
        .expect("pty write exit");

    let exit_deadline = Instant::now() + Duration::from_secs(5);
    let mut got_exit = None;
    while got_exit.is_none() {
        let remaining = exit_deadline.saturating_duration_since(Instant::now());
        assert!(!remaining.is_zero(), "timed out waiting for PtyExit");
        if let Ok(HelperEvent::PtyExit {
            terminal_id,
            exit_code,
        }) = tokio::time::timeout(remaining, events_rx.recv())
            .await
            .expect("exit event timeout")
        {
            if terminal_id == tid {
                got_exit = Some(exit_code);
            }
        }
    }
    assert_eq!(got_exit, Some(Some(7)));

    let reap_deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if unsafe { libc::kill(pty_pid, 0) } != 0 {
            break;
        }
        assert!(
            Instant::now() < reap_deadline,
            "exited PTY pid {pty_pid} was not reaped"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // 4. Spawn a second PTY, close it explicitly, and verify zero orphan child process.
    let spawned2 = client
        .request(ControlRequest::PtySpawn {
            session_key: "ssh:devbox:h7-io".to_string(),
            project_root: env.project_root.to_string_lossy().into_owned(),
            cwd: None,
            cols: Some(80),
            rows: Some(24),
        })
        .await
        .expect("spawn second pty");
    let (tid2, pid2) = match spawned2 {
        ControlResponse::PtySpawned {
            terminal,
            pid: Some(pid),
        } => (terminal.terminal_id, pid as i32),
        other => panic!("expected PtySpawned with pid, got: {other:?}"),
    };
    assert_eq!(unsafe { libc::kill(pid2, 0) }, 0, "second PTY should be alive");

    client
        .request(ControlRequest::PtyClose {
            terminal_id: tid2.clone(),
        })
        .await
        .expect("close second pty");

    let close_deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if unsafe { libc::kill(pid2, 0) } != 0 {
            break;
        }
        assert!(
            Instant::now() < close_deadline,
            "closed PTY pid {pid2} leaked as orphan"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    drop(client);
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .expect("helper exit timeout")
        .expect("wait helper");
    assert!(status.success());
}

#[tokio::test]
async fn scratch_scan_excludes_top_level_uploads() {
    let (env, mut child, client) = spawn_helper_stdio("scratch-scan").await;
    let session_dir = env.root.join("sessions-v1/s1");
    let scratch = session_dir.join("scratch");
    std::fs::create_dir_all(scratch.join("uploads/sub")).unwrap();
    std::fs::create_dir_all(scratch.join("charts")).unwrap();
    std::fs::write(scratch.join("report.html"), "<h1>hi</h1>").unwrap();
    std::fs::write(scratch.join("charts/plot.svg"), "<svg/>").unwrap();
    std::fs::write(scratch.join("uploads/attached.png"), [0x89, 0x50, 0x4E, 0x47]).unwrap();
    std::fs::write(scratch.join("uploads/sub/doc.md"), "# uploaded").unwrap();

    let resp = client
        .request(ControlRequest::ScratchScan {
            session_dir: session_dir.to_string_lossy().into_owned(),
        })
        .await
        .expect("ScratchScan RPC");
    match resp {
        ControlResponse::ScratchScan { artifacts } => {
            let keys: Vec<&str> = artifacts.iter().map(|a| a.artifact_key.as_str()).collect();
            assert_eq!(keys, vec!["charts/plot.svg", "report.html"]);
        }
        other => panic!("unexpected response: {other:?}"),
    }

    drop(client);
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .expect("helper exit timeout")
        .expect("wait helper");
    assert!(status.success());
}

#[cfg(unix)]
#[tokio::test]
async fn artifact_read_subasset_containment_cap_and_binary_roundtrip() {
    use pt_host::MAX_ARTIFACT_BYTES;
    use std::os::unix::fs::symlink;

    let (env, mut child, client) = spawn_helper_stdio("artifact-subasset").await;
    let data_dir = env.root.join("data");
    let session_dir = data_dir.join("sessions-v1/s1");
    let scratch_dir = session_dir.join("scratch");
    let other_session_scratch = data_dir.join("sessions-v1/s2/scratch");
    let outside = env.root.join("outside");
    for d in [&scratch_dir, &other_session_scratch, &outside] {
        std::fs::create_dir_all(d).unwrap();
    }

    std::fs::write(
        scratch_dir.join("index.html"),
        "<html><img src=\"logo.png\"></html>",
    )
    .unwrap();
    let png_bytes: Vec<u8> = vec![
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0xFF, 0xFE, 0x01, 0x7F, 0x80,
    ];
    std::fs::write(scratch_dir.join("logo.png"), &png_bytes).unwrap();
    std::fs::write(scratch_dir.join("credential.json"), "{\"token\":\"secret\"}").unwrap();
    std::fs::write(other_session_scratch.join("secret.txt"), "other-session").unwrap();
    std::fs::write(outside.join("escape.txt"), "outside").unwrap();
    symlink(
        other_session_scratch.join("secret.txt"),
        scratch_dir.join("cross-session.txt"),
    )
    .unwrap();
    symlink(
        outside.join("escape.txt"),
        scratch_dir.join("escape-link.txt"),
    )
    .unwrap();
    let huge_file = std::fs::File::create(scratch_dir.join("huge.bin")).unwrap();
    huge_file
        .set_len((MAX_ARTIFACT_BYTES + 1) as u64)
        .unwrap();

    // 1. Binary subasset round-trip
    let sid = client.allocate_stream_id();
    let mut inbound = client.register_inbound_stream(sid);
    let resp = client
        .request(ControlRequest::ArtifactReadSubasset {
            stream_id: sid,
            project_path: env.project_root.to_string_lossy().into_owned(),
            declared_cwds: Vec::new(),
            session_dir: Some(session_dir.to_string_lossy().into_owned()),
            session_id: "s1".to_string(),
            data_path: Some(data_dir.to_string_lossy().into_owned()),
            artifact_path: "scratch/index.html".to_string(),
            subasset_rel_path: "logo.png".to_string(),
        })
        .await
        .expect("read binary subasset");
    assert!(matches!(
        resp,
        ControlResponse::ArtifactStreamStarted { is_scratch: true, .. }
    ));
    let mut got = Vec::new();
    while let Some(chunk) = inbound.next_chunk().await.expect("chunk") {
        got.extend_from_slice(&chunk);
    }
    drop(inbound);
    assert_eq!(got, png_bytes);

    // 2. credential.json denied
    let sid = client.allocate_stream_id();
    let inb = client.register_inbound_stream(sid);
    let err = client
        .request(ControlRequest::ArtifactReadSubasset {
            stream_id: sid,
            project_path: env.project_root.to_string_lossy().into_owned(),
            declared_cwds: Vec::new(),
            session_dir: Some(session_dir.to_string_lossy().into_owned()),
            session_id: "s1".to_string(),
            data_path: Some(data_dir.to_string_lossy().into_owned()),
            artifact_path: "scratch/index.html".to_string(),
            subasset_rel_path: "credential.json".to_string(),
        })
        .await
        .expect_err("credential.json must be denied");
    drop(inb);
    assert!(matches!(
        err,
        HelperClientError::Remote(HelperWireError::PathOutsideRoot { .. })
    ));

    // 3. Cross-session symlink denied
    let sid = client.allocate_stream_id();
    let inb = client.register_inbound_stream(sid);
    let err = client
        .request(ControlRequest::ArtifactReadSubasset {
            stream_id: sid,
            project_path: env.project_root.to_string_lossy().into_owned(),
            declared_cwds: Vec::new(),
            session_dir: Some(session_dir.to_string_lossy().into_owned()),
            session_id: "s1".to_string(),
            data_path: Some(data_dir.to_string_lossy().into_owned()),
            artifact_path: "scratch/index.html".to_string(),
            subasset_rel_path: "cross-session.txt".to_string(),
        })
        .await
        .expect_err("cross-session symlink must be denied");
    drop(inb);
    assert!(matches!(
        err,
        HelperClientError::Remote(HelperWireError::PathOutsideRoot { .. })
    ));

    // 4. Outside symlink denied
    let sid = client.allocate_stream_id();
    let inb = client.register_inbound_stream(sid);
    let err = client
        .request(ControlRequest::ArtifactReadSubasset {
            stream_id: sid,
            project_path: env.project_root.to_string_lossy().into_owned(),
            declared_cwds: Vec::new(),
            session_dir: Some(session_dir.to_string_lossy().into_owned()),
            session_id: "s1".to_string(),
            data_path: Some(data_dir.to_string_lossy().into_owned()),
            artifact_path: "scratch/index.html".to_string(),
            subasset_rel_path: "escape-link.txt".to_string(),
        })
        .await
        .expect_err("outside symlink must be denied");
    drop(inb);
    assert!(matches!(
        err,
        HelperClientError::Remote(HelperWireError::PathOutsideRoot { .. })
    ));

    // 5. >16 MiB file rejected with FileTooLarge
    let sid = client.allocate_stream_id();
    let inb = client.register_inbound_stream(sid);
    let err = client
        .request(ControlRequest::ArtifactReadSubasset {
            stream_id: sid,
            project_path: env.project_root.to_string_lossy().into_owned(),
            declared_cwds: Vec::new(),
            session_dir: Some(session_dir.to_string_lossy().into_owned()),
            session_id: "s1".to_string(),
            data_path: Some(data_dir.to_string_lossy().into_owned()),
            artifact_path: "scratch/index.html".to_string(),
            subasset_rel_path: "huge.bin".to_string(),
        })
        .await
        .expect_err(">16 MiB subasset must be rejected");
    drop(inb);
    assert!(matches!(
        err,
        HelperClientError::Remote(HelperWireError::FileTooLarge { .. })
    ));

    drop(client);
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .expect("helper exit timeout")
        .expect("wait helper");
    assert!(status.success());
}

#[cfg(unix)]
#[tokio::test]
async fn export_session_streams_raw_binary_and_cleans_up_temp_dir_on_success_and_failure() {
    use std::os::unix::fs::PermissionsExt;

    let (env, mut child, client) = spawn_helper_stdio("export-session").await;
    let fixture_bin = env.root.join("fixture.bin");
    let mut expected_bytes = Vec::with_capacity(200_000);
    expected_bytes.extend_from_slice(&[0x1F, 0x8B, 0x08, 0x00, 0x00, 0xFF, 0xFE, 0x80]);
    for i in 0..200_000usize {
        expected_bytes.push((i % 251) as u8);
    }
    std::fs::write(&fixture_bin, &expected_bytes).unwrap();

    let recorded_ok_path = env.root.join("recorded_ok_path.txt");
    let recorded_fail_path = env.root.join("recorded_fail_path.txt");

    let ok_script = env.root.join("fake-polytoken-ok.sh");
    std::fs::write(
        &ok_script,
        format!(
            "#!/bin/sh\n\
             out=\"\"\n\
             while [ $# -gt 0 ]; do\n\
               if [ \"$1\" = \"--output-file\" ]; then shift; out=\"$1\"; fi\n\
               shift\n\
             done\n\
             printf '%s' \"$out\" > {}\n\
             cp {} \"$out\"\n",
            recorded_ok_path.display(),
            fixture_bin.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&ok_script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let fail_script = env.root.join("fake-polytoken-fail.sh");
    std::fs::write(
        &fail_script,
        format!(
            "#!/bin/sh\n\
             out=\"\"\n\
             while [ $# -gt 0 ]; do\n\
               if [ \"$1\" = \"--output-file\" ]; then shift; out=\"$1\"; fi\n\
               shift\n\
             done\n\
             printf '%s' \"$out\" > {}\n\
             printf 'partial' > \"$out\"\n\
             echo 'simulated export failure' >&2\n\
             exit 1\n",
            recorded_fail_path.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&fail_script, std::fs::Permissions::from_mode(0o755)).unwrap();

    // 1. Success path: streams exact binary bytes and removes remote temp dir afterwards.
    let sid = client.allocate_stream_id();
    let mut inbound = client.register_inbound_stream(sid);
    let resp = client
        .request(ControlRequest::ExportSessionStart {
            stream_id: sid,
            session_id: "sess-exp-1".to_string(),
            format: "tar".to_string(),
            data_path: None,
            polytoken_bin: Some(ok_script.to_string_lossy().into_owned()),
        })
        .await
        .expect("ExportSessionStart should succeed");
    assert!(matches!(resp, ControlResponse::StreamStarted { .. }));

    let mut received = Vec::new();
    while let Some(chunk) = inbound.next_chunk().await.expect("export chunk") {
        received.extend_from_slice(&chunk);
    }
    drop(inbound);
    assert_eq!(received, expected_bytes);

    let remote_tmp_file = PathBuf::from(std::fs::read_to_string(&recorded_ok_path).unwrap());
    let remote_tmp_dir = remote_tmp_file.parent().unwrap().to_path_buf();
    let deadline = Instant::now() + Duration::from_secs(2);
    while remote_tmp_dir.exists() {
        assert!(
            Instant::now() < deadline,
            "remote export temp dir was not cleaned up after success: {}",
            remote_tmp_dir.display()
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(!remote_tmp_file.exists());

    // 2. Failure path: returns error and removes remote temp dir immediately.
    let sid = client.allocate_stream_id();
    let inb = client.register_inbound_stream(sid);
    let err = client
        .request(ControlRequest::ExportSessionStart {
            stream_id: sid,
            session_id: "sess-exp-fail".to_string(),
            format: "html".to_string(),
            data_path: None,
            polytoken_bin: Some(fail_script.to_string_lossy().into_owned()),
        })
        .await
        .expect_err("failing export-session must return error");
    drop(inb);
    assert!(err.to_string().contains("simulated export failure"));

    let fail_tmp_file = PathBuf::from(std::fs::read_to_string(&recorded_fail_path).unwrap());
    let fail_tmp_dir = fail_tmp_file.parent().unwrap();
    assert!(
        !fail_tmp_dir.exists(),
        "remote export temp dir was not cleaned up on failure: {}",
        fail_tmp_dir.display()
    );

    drop(client);
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .expect("helper exit timeout")
        .expect("wait helper");
    assert!(status.success());
}

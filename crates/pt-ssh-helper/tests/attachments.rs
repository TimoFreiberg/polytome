use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use pt_host::{
    ControlRequest, ControlResponse, HelperClient, HelperClientError, HelperWireError,
    BULK_CHUNK_BYTES, DEFAULT_STREAM_WINDOW_BYTES, MAX_ATTACHMENT_UPLOAD_BYTES,
};
use sha2::{Digest, Sha256};
use tokio::process::{Child, Command};
use uuid::Uuid;

struct TempDir(PathBuf);
impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "pt-ssh-helper-att-{label}-{}",
            Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn spawn_helper(home: &Path) -> (Child, HelperClient) {
    let bin = env!("CARGO_BIN_EXE_pt-ssh-helper");
    let mut cmd = Command::new(bin);
    cmd.arg("--stdio")
        .env("HOME", home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .env("XDG_DATA_HOME", home.join(".local/share"))
        .env("XDG_STATE_HOME", home.join(".local/state"))
        .env("XDG_CACHE_HOME", home.join(".cache"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().expect("spawn pt-ssh-helper");
    let stdout = child.stdout.take().expect("stdout");
    let stdin = child.stdin.take().expect("stdin");
    let client = HelperClient::connect(stdout, stdin)
        .await
        .expect("connect HelperClient");
    (child, client)
}

fn list_uploads(session_dir: &Path) -> Vec<String> {
    let dir = session_dir.join("scratch/uploads");
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[tokio::test]
async fn helper_attachment_upload_25mb_boundary_unique_names_and_traversal() {
    let tmp = TempDir::new("boundary");
    let home = tmp.0.join("home");
    let session_dir = home.join(".local/share/polytoken/sessions-v1/sess-h9");
    std::fs::create_dir_all(&session_dir).expect("create session dir");

    let (mut child, client) = spawn_helper(&home).await;

    // 1. Exact 25 MiB upload succeeds with matching SHA-256.
    let stream_id = client.allocate_stream_id();
    let req = client
        .start_request(ControlRequest::UploadAttachmentStart {
            stream_id,
            session_dir: "~/.local/share/polytoken/sessions-v1/sess-h9".to_string(),
            filename: "exact.bin".to_string(),
            expected_bytes: Some(MAX_ATTACHMENT_UPLOAD_BYTES),
        })
        .await
        .expect("start 25MB upload");
    let mut sender = client
        .open_outbound_stream(stream_id, DEFAULT_STREAM_WINDOW_BYTES, BULK_CHUNK_BYTES)
        .expect("open outbound stream");

    let chunk = vec![0x5Au8; 256 * 1024];
    let mut hasher = Sha256::new();
    let mut sent = 0u64;
    while sent < MAX_ATTACHMENT_UPLOAD_BYTES {
        let take = ((MAX_ATTACHMENT_UPLOAD_BYTES - sent) as usize).min(chunk.len());
        sender.send_bytes(&chunk[..take]).await.expect("send chunk");
        hasher.update(&chunk[..take]);
        sent += take as u64;
    }
    sender.finish(Vec::new()).expect("finish stream");

    let resp = tokio::time::timeout(Duration::from_secs(30), req.wait())
        .await
        .expect("25MB upload timeout")
        .expect("25MB upload response");
    let digest = hasher.finalize();
    let expected_sha: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    match resp {
        ControlResponse::UploadAttachmentComplete {
            rel_path,
            bytes_written,
            sha256,
        } => {
            assert_eq!(rel_path, "scratch/uploads/exact.bin");
            assert_eq!(bytes_written, MAX_ATTACHMENT_UPLOAD_BYTES);
            assert_eq!(sha256, expected_sha);
        }
        other => panic!("unexpected response: {other:?}"),
    }

    // 2. Duplicate filename allocates unique name without overwriting.
    let stream_id2 = client.allocate_stream_id();
    let req2 = client
        .start_request(ControlRequest::UploadAttachmentStart {
            stream_id: stream_id2,
            session_dir: session_dir.to_string_lossy().into_owned(),
            filename: "exact.bin".to_string(),
            expected_bytes: Some(5),
        })
        .await
        .expect("start second upload");
    let mut sender2 = client
        .open_outbound_stream(stream_id2, DEFAULT_STREAM_WINDOW_BYTES, BULK_CHUNK_BYTES)
        .expect("open second stream");
    sender2.send_bytes(b"hello").await.expect("send hello");
    sender2.finish(Vec::new()).expect("finish second");
    match req2.wait().await.expect("second upload response") {
        ControlResponse::UploadAttachmentComplete {
            rel_path,
            bytes_written,
            ..
        } => {
            assert_eq!(rel_path, "scratch/uploads/exact-2.bin");
            assert_eq!(bytes_written, 5);
        }
        other => panic!("unexpected response: {other:?}"),
    }

    // 3. 25 MiB + 1 byte without expected_bytes is rejected cleanly and cleans up temp file.
    let stream_id3 = client.allocate_stream_id();
    let req3 = client
        .start_request(ControlRequest::UploadAttachmentStart {
            stream_id: stream_id3,
            session_dir: session_dir.to_string_lossy().into_owned(),
            filename: "oversize.bin".to_string(),
            expected_bytes: None,
        })
        .await
        .expect("start oversize upload");
    let mut sender3 = client
        .open_outbound_stream(stream_id3, DEFAULT_STREAM_WINDOW_BYTES, BULK_CHUNK_BYTES)
        .expect("open oversize stream");
    let mut sent = 0u64;
    let mut send_failed = false;
    while sent < MAX_ATTACHMENT_UPLOAD_BYTES {
        let take = ((MAX_ATTACHMENT_UPLOAD_BYTES - sent) as usize).min(chunk.len());
        if sender3.send_bytes(&chunk[..take]).await.is_err() {
            send_failed = true;
            break;
        }
        sent += take as u64;
    }
    if !send_failed {
        let _ = sender3.send_bytes(&[0x01]).await;
        let _ = sender3.finish(Vec::new());
    }
    let err3 = tokio::time::timeout(Duration::from_secs(30), req3.wait())
        .await
        .expect("oversize timeout")
        .expect_err("25MB + 1 must fail");
    assert!(
        matches!(
            err3,
            HelperClientError::Remote(HelperWireError::FileTooLarge { .. })
        ),
        "expected FileTooLarge, got {err3:?}"
    );

    // 4. Path traversal rejected.
    let stream_id4 = client.allocate_stream_id();
    let req4 = client
        .start_request(ControlRequest::UploadAttachmentStart {
            stream_id: stream_id4,
            session_dir: session_dir.to_string_lossy().into_owned(),
            filename: "../escape.txt".to_string(),
            expected_bytes: Some(4),
        })
        .await
        .expect("start traversal upload");
    let err4 = req4
        .wait()
        .await
        .expect_err("traversal filename must fail");
    assert!(
        matches!(
            err4,
            HelperClientError::Remote(HelperWireError::PathOutsideRoot { .. })
        ),
        "expected PathOutsideRoot, got {err4:?}"
    );

    // Only exact.bin and exact-2.bin should exist (zero leftover .tmp files).
    assert_eq!(
        list_uploads(&session_dir),
        vec!["exact-2.bin".to_string(), "exact.bin".to_string()]
    );

    client.close();
    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
}

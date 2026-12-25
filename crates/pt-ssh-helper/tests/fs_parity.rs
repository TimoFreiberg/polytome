//! Parity test suite comparing `RemoteHostFs` (over a real `pt-ssh-helper --stdio`
//! child process) side-by-side against `LocalHostFs` and `pt_host::file_links`.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use pt_bridge::{EvidenceEntry, EvidenceKind, FileLinkSource, FsEntryKind};
use pt_fleet::{HostFs, HostFsError, LocalHostFs};
use pt_host::{
    format_ready_marker, read_frame, ControlRequest, ControlResponse, HelperClient, RemoteHostFs,
    HELPER_PROTOCOL_VERSION, MAX_FRAME_BYTES,
};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

fn helper_bin() -> &'static str {
    env!("CARGO_BIN_EXE_pt-ssh-helper")
}

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "pt-ssh-helper-parity-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct SpawnedHelper {
    child: tokio::process::Child,
    _isolated_env: TempDir,
}

async fn spawn_helper_with_env(
    envs: &[(&str, &str)],
) -> (SpawnedHelper, HelperClient, RemoteHostFs) {
    let iso = TempDir::new("helper-env");
    let iso_home = iso.path().join("home");
    let iso_xdg_config = iso.path().join("xdg-config");
    let iso_xdg_data = iso.path().join("xdg-data");
    let iso_xdg_cache = iso.path().join("xdg-cache");
    let iso_gitconfig = iso.path().join("gitconfig");
    for dir in [&iso_home, &iso_xdg_config, &iso_xdg_data, &iso_xdg_cache] {
        std::fs::create_dir_all(dir).expect("create isolated env dir");
    }
    std::fs::write(&iso_gitconfig, "").expect("create empty gitconfig");

    let mut cmd = Command::new(helper_bin());
    cmd.arg("--stdio")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .env("HOME", &iso_home)
        .env("XDG_CONFIG_HOME", &iso_xdg_config)
        .env("XDG_DATA_HOME", &iso_xdg_data)
        .env("XDG_CACHE_HOME", &iso_xdg_cache)
        .env("GIT_CONFIG_GLOBAL", &iso_gitconfig)
        .env("GIT_CONFIG_NOSYSTEM", "1");
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn().expect("spawn pt-ssh-helper --stdio");
    let stdin = child.stdin.take().expect("helper stdin");
    let stdout = child.stdout.take().expect("helper stdout");
    let client = HelperClient::connect(stdout, stdin)
        .await
        .expect("connect to pt-ssh-helper");
    let remote = RemoteHostFs::new("ssh:parity-test", client.clone());
    (
        SpawnedHelper {
            child,
            _isolated_env: iso,
        },
        client,
        remote,
    )
}

async fn shutdown_helper(
    mut spawned: SpawnedHelper,
    client: HelperClient,
    remote: RemoteHostFs,
) {
    drop(remote);
    drop(client);
    let status = tokio::time::timeout(Duration::from_secs(3), spawned.child.wait())
        .await
        .expect("helper exit timeout")
        .expect("wait helper");
    assert!(status.success(), "helper should exit 0 on stdin EOF");
}

/// Minimal valid 1x1 PNG image bytes.
const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, // PNG signature
    0x00, 0x00, 0x00, 0x0D, // IHDR length
    0x49, 0x48, 0x44, 0x52, // IHDR
    0x00, 0x00, 0x00, 0x01, // width = 1
    0x00, 0x00, 0x00, 0x01, // height = 1
    0x08, 0x02, 0x00, 0x00, 0x00, // 8-bit RGB
    0x90, 0x77, 0x53, 0xDE, // CRC
    0x00, 0x00, 0x00, 0x0C, // IDAT length
    0x49, 0x44, 0x41, 0x54, // IDAT
    0x08, 0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00,
    0x18, 0xDD, 0x8D, 0xB0, // CRC
    0x00, 0x00, 0x00, 0x00, // IEND length
    0x49, 0x45, 0x4E, 0x44, // IEND
    0xAE, 0x42, 0x60, 0x82, // CRC
];

#[tokio::test]
async fn hello_probes_remote_home_and_config_root_with_xdg_and_override() {
    let tmp = TempDir::new("hello-env");
    let fake_home = tmp.path().join("home");
    let fake_xdg = tmp.path().join("xdg");
    let override_cfg = tmp.path().join("custom-polytoken");
    std::fs::create_dir_all(&fake_home).unwrap();
    std::fs::create_dir_all(fake_xdg.join("polytoken")).unwrap();
    std::fs::create_dir_all(&override_cfg).unwrap();

    let (child, client, remote) = spawn_helper_with_env(&[
        ("HOME", fake_home.to_str().unwrap()),
        ("XDG_CONFIG_HOME", fake_xdg.to_str().unwrap()),
    ])
    .await;

    // 1. Without config_path_override: resolves XDG_CONFIG_HOME/polytoken.
    match client.hello(None).await.expect("hello default") {
        ControlResponse::Hello {
            protocol_version,
            home_dir,
            config_root,
            ..
        } => {
            assert_eq!(protocol_version, HELPER_PROTOCOL_VERSION);
            assert_eq!(home_dir.as_deref(), Some(fake_home.to_str().unwrap()));
            let expected = fake_xdg.join("polytoken");
            assert_eq!(config_root.as_deref(), Some(expected.to_str().unwrap()));
        }
        other => panic!("unexpected hello response: {other:?}"),
    }

    // 2. With config_path_override: respects explicit override.
    match client
        .hello(Some(override_cfg.to_string_lossy().into_owned()))
        .await
        .expect("hello override")
    {
        ControlResponse::Hello { config_root, .. } => {
            assert_eq!(config_root.as_deref(), Some(override_cfg.to_str().unwrap()));
        }
        other => panic!("unexpected hello response: {other:?}"),
    }

    shutdown_helper(child, client, remote).await;
}

#[tokio::test]
async fn remote_host_fs_matches_local_host_fs_reads_stat_list_catalog_and_errors() {
    let tmp = TempDir::new("reads");
    let root = tmp.path().join("repo");
    let outside = tmp.path().join("outside");
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::create_dir_all(root.join(".workspaces/ws1/src")).unwrap();
    std::fs::create_dir_all(root.join(".git/objects")).unwrap();
    std::fs::create_dir_all(&outside).unwrap();

    std::fs::write(root.join(".gitignore"), "ignored.log\n").unwrap();
    std::fs::write(root.join("README.md"), "# Hello Polytome\n").unwrap();
    std::fs::write(root.join("src/main.rs"), "fn main() { println!(\"hi\"); }\n").unwrap();
    std::fs::write(root.join(".workspaces/ws1/src/lib.rs"), "pub fn ok() {}\n").unwrap();
    std::fs::write(root.join("ignored.log"), "secret log\n").unwrap();
    std::fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    std::fs::write(root.join("blob.bin"), [0x00, 0xFF, 0x01, 0x02]).unwrap();
    std::fs::write(root.join("pixel.png"), TINY_PNG).unwrap();
    std::fs::write(root.join("bad.png"), b"not-a-png").unwrap();
    std::fs::write(outside.join("secret.txt"), "top-secret").unwrap();

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("escape.txt")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("escape_dir")).unwrap();
    }

    let (child, client, remote) = spawn_helper_with_env(&[]).await;
    let local = LocalHostFs;

    // 1. list parity (root & nested)
    let local_root = local.list(&root, "").await.unwrap();
    let remote_root = remote.list(&root, "").await.unwrap();
    assert_eq!(remote_root.rel_path, local_root.rel_path);
    assert_eq!(remote_root.entries, local_root.entries);

    let local_src = local.list(&root, "src").await.unwrap();
    let remote_src = remote.list(&root, "src").await.unwrap();
    assert_eq!(remote_src.entries, local_src.entries);

    // 2. stat parity (file & dir)
    let local_stat = local.stat(&root, "README.md").await.unwrap();
    let remote_stat = remote.stat(&root, "README.md").await.unwrap();
    assert_eq!(remote_stat, local_stat);
    assert_eq!(remote_stat.kind, FsEntryKind::File);

    let local_dir_stat = local.stat(&root, "src").await.unwrap();
    let remote_dir_stat = remote.stat(&root, "src").await.unwrap();
    assert_eq!(remote_dir_stat, local_dir_stat);
    assert_eq!(remote_dir_stat.kind, FsEntryKind::Dir);

    // 3. read_text parity
    let local_read = local.read_text(&root, "src/main.rs", None).await.unwrap();
    let remote_read = remote.read_text(&root, "src/main.rs", None).await.unwrap();
    assert_eq!(remote_read, local_read);

    // 4. read_image parity
    let local_img = local.read_image(&root, "pixel.png", None).await.unwrap();
    let remote_img = remote.read_image(&root, "pixel.png", None).await.unwrap();
    assert_eq!(remote_img, local_img);
    assert_eq!(remote_img.mime, "image/png");

    // 5. catalog parity (includes repo root + .workspaces/*, excludes .git & ignored.log)
    let local_cat = local.catalog(&root, None).await.unwrap();
    let remote_cat = remote.catalog(&root, None).await.unwrap();
    assert_eq!(remote_cat, local_cat);
    assert!(remote_cat.entries.iter().any(|e| e.rel_path == "src/main.rs"));
    assert!(remote_cat
        .entries
        .iter()
        .any(|e| e.rel_path == ".workspaces/ws1/src/lib.rs"));
    assert!(!remote_cat.entries.iter().any(|e| e.rel_path == "ignored.log"));
    assert!(!remote_cat
        .entries
        .iter()
        .any(|e| e.rel_path == ".git" || e.rel_path.starts_with(".git/")));

    // 6. Error parity: NotFound, NotADirectory, NotAFile, BinaryFile, FileTooLarge, UnsupportedImageFormat
    assert!(matches!(
        remote.read_text(&root, "missing.txt", None).await,
        Err(HostFsError::NotFound(_))
    ));
    assert!(matches!(
        remote.list(&root, "README.md").await,
        Err(HostFsError::NotADirectory(_))
    ));
    assert!(matches!(
        remote.read_text(&root, "src", None).await,
        Err(HostFsError::NotAFile(_))
    ));
    assert!(matches!(
        remote.read_text(&root, "blob.bin", None).await,
        Err(HostFsError::BinaryFile(_))
    ));
    assert!(matches!(
        remote.read_text(&root, "README.md", Some(4)).await,
        Err(HostFsError::FileTooLarge { size, max_bytes: 4 }) if size > 4
    ));
    assert!(matches!(
        remote.read_image(&root, "bad.png", None).await,
        Err(HostFsError::UnsupportedImageFormat(_))
    ));

    // 7. Traversal & symlink escape rejection parity
    assert!(matches!(
        remote.read_text(&root, "../outside/secret.txt", None).await,
        Err(HostFsError::PathOutsideRoot(_))
    ));
    assert!(matches!(
        remote.read_text(&root, "/etc/passwd", None).await,
        Err(HostFsError::PathOutsideRoot(_))
    ));
    #[cfg(unix)]
    {
        assert!(matches!(
            remote.read_text(&root, "escape.txt", None).await,
            Err(HostFsError::PathOutsideRoot(_))
        ));
        assert!(matches!(
            remote.list(&root, "escape_dir").await,
            Err(HostFsError::PathOutsideRoot(_))
        ));
        assert!(matches!(
            remote.stat(&root, "escape.txt").await,
            Err(HostFsError::PathOutsideRoot(_))
        ));
        assert!(matches!(
            remote
                .write_text_cas(&root, "escape.txt", "pwned", None)
                .await,
            Err(HostFsError::PathOutsideRoot(_))
        ));
    }

    shutdown_helper(child, client, remote).await;
}

#[tokio::test]
async fn remote_host_fs_cas_write_success_conflict_and_vcs_denial() {
    let tmp = TempDir::new("cas-write");
    let root = tmp.path().join("repo");
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::write(root.join("doc.md"), "v1\n").unwrap();

    let (child, client, remote) = spawn_helper_with_env(&[]).await;
    let local = LocalHostFs;

    let initial = remote.read_text(&root, "doc.md", None).await.unwrap();
    assert_eq!(initial.content, "v1\n");

    // 1. Matching CAS write succeeds and returns updated sha256.
    let saved = remote
        .write_text_cas(&root, "doc.md", "v2\n", Some(&initial.sha256))
        .await
        .unwrap();
    assert_eq!(saved.rel_path, "doc.md");
    assert_eq!(saved.size, 3);
    assert_ne!(saved.sha256, initial.sha256);

    // Confirm local disk sees exact same bytes and hash.
    let after_local = local.read_text(&root, "doc.md", None).await.unwrap();
    assert_eq!(after_local.content, "v2\n");
    assert_eq!(after_local.sha256, saved.sha256);

    // 2. Stale expected_sha256 returns exact HostFsError::FileConflict { current_hash }.
    let err = remote
        .write_text_cas(&root, "doc.md", "v3-stale\n", Some(&initial.sha256))
        .await
        .expect_err("stale CAS hash must conflict");
    match err {
        HostFsError::FileConflict { current_hash } => {
            assert_eq!(current_hash.as_deref(), Some(saved.sha256.as_str()));
        }
        other => panic!("expected FileConflict, got {other:?}"),
    }
    // File on disk must be untouched after conflict.
    assert_eq!(std::fs::read_to_string(root.join("doc.md")).unwrap(), "v2\n");

    // 3. VCS metadata write denied.
    assert!(matches!(
        remote
            .write_text_cas(&root, ".git/config", "bad", None)
            .await,
        Err(HostFsError::PathOutsideRoot(_))
    ));

    shutdown_helper(child, client, remote).await;
}

#[tokio::test]
async fn remote_host_fs_lost_save_reply_never_retries_and_recovers_via_reread() {
    let tmp = TempDir::new("lost-reply");
    let root = tmp.path().join("repo");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("note.txt"), "before\n").unwrap();

    // Build an in-memory duplex transport that accepts one FsWriteTextCas frame,
    // commits the write locally to simulate a remote commit whose reply is lost in transit,
    // and immediately closes the transport without sending ControlResponse.
    let (client_read, mut server_write) = tokio::io::duplex(64 * 1024);
    let (mut server_read, client_write) = tokio::io::duplex(64 * 1024);

    let root_for_server = root.clone();
    let server_task = tokio::spawn(async move {
        let marker = format_ready_marker(HELPER_PROTOCOL_VERSION);
        server_write.write_all(marker.as_bytes()).await.unwrap();
        server_write.flush().await.unwrap();

        let frame = read_frame(&mut server_read, MAX_FRAME_BYTES)
            .await
            .unwrap()
            .expect("write frame");
        let req: ControlRequest = serde_json::from_slice(&frame.payload).unwrap();
        match req {
            ControlRequest::FsWriteTextCas {
                rel_path, content, ..
            } => {
                // Commit on "remote" disk, then drop connection before replying!
                std::fs::write(root_for_server.join(rel_path), content).unwrap();
            }
            other => panic!("expected FsWriteTextCas, got {other:?}"),
        }
        drop(server_write);
        drop(server_read);
    });

    let client = HelperClient::connect(client_read, client_write)
        .await
        .expect("connect fake lost-reply helper");
    let remote = RemoteHostFs::new("ssh:flaky", client);

    let err = remote
        .write_text_cas(&root, "note.txt", "after\n", None)
        .await
        .expect_err("lost save reply must return error");
    match err {
        HostFsError::Io(io_err) => {
            assert_eq!(io_err.kind(), std::io::ErrorKind::ConnectionAborted);
            assert!(
                io_err.to_string().contains("lost SSH helper reply"),
                "unexpected error message: {io_err}"
            );
        }
        other => panic!("expected ConnectionAborted Io error, got {other:?}"),
    }
    server_task.await.unwrap();

    // Reconnecting to a fresh real helper lets the caller re-read the true current hash cleanly.
    let (child, fresh_client, fresh_remote) = spawn_helper_with_env(&[]).await;
    let reread = fresh_remote.read_text(&root, "note.txt", None).await.unwrap();
    assert_eq!(reread.content, "after\n");
    assert_eq!(reread.sha256, pt_fleet::sha256_hex(b"after\n"));

    shutdown_helper(child, fresh_client, fresh_remote).await;
}

#[tokio::test]
async fn resolve_transcript_paths_matches_local_parity() {
    let tmp = TempDir::new("file-links");
    let root = tmp.path().join("repo");
    let outside = tmp.path().join("outside");
    for sub in ["src", "docs", ".workspaces/a", ".workspaces/b"] {
        std::fs::create_dir_all(root.join(sub)).unwrap();
    }
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(root.join("notes.md"), "# root notes\n").unwrap();
    std::fs::write(root.join("docs/notes.md"), "# docs notes\n").unwrap();
    std::fs::write(root.join(".workspaces/a/notes.md"), "# ws a notes\n").unwrap();
    std::fs::write(root.join(".workspaces/b/notes.md"), "# ws b notes\n").unwrap();
    std::fs::write(root.join("src/long_file.ts"), "export const x = 1;\n").unwrap();
    std::fs::write(outside.join("secret.txt"), "secret\n").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("escape_link.txt")).unwrap();

    let canon = std::fs::canonicalize(&root).unwrap();
    let evidence = vec![
        EvidenceEntry {
            call_id: None,
            prompt_id: Some("p0".into()),
            turn_index: 0,
            kind: EvidenceKind::Read,
            abs_path: canon.join(".workspaces/b/notes.md").to_string_lossy().into_owned(),
            diff_preview: None,
            subagent_id: None,
        },
        EvidenceEntry {
            call_id: None,
            prompt_id: Some("p1".into()),
            turn_index: 1,
            kind: EvidenceKind::Cwd,
            abs_path: canon.join(".workspaces/a").to_string_lossy().into_owned(),
            diff_preview: None,
            subagent_id: None,
        },
        EvidenceEntry {
            call_id: None,
            prompt_id: Some("p1".into()),
            turn_index: 1,
            kind: EvidenceKind::Edit,
            abs_path: canon.join(".workspaces/a/notes.md").to_string_lossy().into_owned(),
            diff_preview: None,
            subagent_id: None,
        },
    ];

    let candidates = vec![
        "docs/notes.md".to_string(),
        "notes.md:12:5".to_string(),
        "src/long_file.ts:40:3".to_string(),
        "../outside/secret.txt".to_string(),
        "escape_link.txt".to_string(),
    ];

    let (child, client, remote) = spawn_helper_with_env(&[]).await;

    let local_res = pt_host::file_links::resolve_transcript_paths(
        "local",
        &root,
        &evidence,
        Some(1),
        Some("p1"),
        &candidates,
        false,
    )
    .await
    .unwrap();

    let remote_res = remote
        .resolve_transcript_paths(&root, &evidence, Some(1), Some("p1"), &candidates, false)
        .await
        .unwrap();

    assert_eq!(remote_res, local_res);
    assert_eq!(
        remote_res.matches[0].best.as_ref().unwrap().source,
        FileLinkSource::Explicit
    );
    assert_eq!(
        remote_res.matches[1].best.as_ref().unwrap().rel_path,
        ".workspaces/a/notes.md"
    );
    assert_eq!(
        remote_res.matches[1].best.as_ref().unwrap().source,
        FileLinkSource::TurnWriteTarget
    );
    assert_eq!(remote_res.matches[1].best.as_ref().unwrap().line, Some(12));
    assert_eq!(remote_res.matches[1].best.as_ref().unwrap().col, Some(5));
    assert!(remote_res.matches[3].best.is_none());
    assert!(remote_res.matches[4].best.is_none());

    // Out-of-root absolute paths must NOT resolve remotely (in either literal or non-literal mode),
    // while in-root absolute paths still resolve to their relative target.
    let outside_abs = outside.join("secret.txt").to_string_lossy().into_owned();
    let in_root_abs = canon.join("src/long_file.ts").to_string_lossy().into_owned();
    for literal in [false, true] {
        let abs_res = remote
            .resolve_transcript_paths(
                &root,
                &[],
                None,
                None,
                &[outside_abs.clone(), in_root_abs.clone()],
                literal,
            )
            .await
            .unwrap();
        assert!(
            abs_res.matches[0].best.is_none(),
            "remote resolve_transcript_paths(literal={literal}) must reject out-of-root absolute path"
        );
        assert_eq!(
            abs_res.matches[1]
                .best
                .as_ref()
                .expect("in-root absolute path must resolve remotely")
                .rel_path,
            "src/long_file.ts"
        );
    }

    shutdown_helper(child, client, remote).await;
}

#[tokio::test]
async fn remote_search_project_files_finds_matches_past_2500_and_honors_include_ignored() {
    let tmp = TempDir::new("remote-search-2500");
    let root = tmp.path().join("repo");
    std::fs::create_dir_all(root.join("many")).unwrap();
    std::fs::write(root.join(".gitignore"), "ignored_remote.log\n").unwrap();
    std::fs::write(root.join("ignored_remote.log"), "ignored\n").unwrap();
    for i in 0..2600usize {
        std::fs::write(root.join("many").join(format!("item_{i:04}.txt")), "x").unwrap();
    }
    std::fs::write(root.join("zzz_past_2500_target.rs"), "pub fn found() {}\n").unwrap();

    let (child, client, remote) = spawn_helper_with_env(&[]).await;

    // Exact match beyond 2,500 files must be found by helper-side filtering.
    let found = remote
        .search_project_files(&root, "zzz_past_2500_target", false, Some(10))
        .await
        .expect("remote search beyond 2500");
    assert!(!found.unavailable);
    assert!(!found.truncated);
    assert_eq!(found.entries.len(), 1);
    assert_eq!(found.entries[0].path, "zzz_past_2500_target.rs");

    // include_ignored: false hides gitignored file; include_ignored: true reveals it.
    let hidden = remote
        .search_project_files(&root, "ignored_remote.log", false, Some(10))
        .await
        .expect("remote search include_ignored=false");
    assert!(hidden.entries.is_empty());

    let shown = remote
        .search_project_files(&root, "ignored_remote.log", true, Some(10))
        .await
        .expect("remote search include_ignored=true");
    assert_eq!(shown.entries.len(), 1);
    assert_eq!(shown.entries[0].path, "ignored_remote.log");

    shutdown_helper(child, client, remote).await;
}

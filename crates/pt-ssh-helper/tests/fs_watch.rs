//! Integration tests for remote file watching over `pt-ssh-helper --stdio` (Slice H6).

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use pt_bridge::{FsWatchEvent, FsWatchEventKind};
use pt_host::watcher::MAX_PENDING_WATCH_PATHS;
use pt_host::{
    ControlRequest, ControlResponse, HelperClient, HelperClientError, HelperEvent, HelperWireError,
};
use tokio::process::Command;
use tokio::sync::broadcast;

fn helper_bin() -> &'static str {
    env!("CARGO_BIN_EXE_pt-ssh-helper")
}

struct WatchTestEnv {
    root: PathBuf,
    home: PathBuf,
    xdg_config_home: PathBuf,
    xdg_data_home: PathBuf,
    xdg_state_home: PathBuf,
    xdg_cache_home: PathBuf,
    project_root: PathBuf,
}

impl WatchTestEnv {
    fn new(label: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "pt-ssh-helper-watch-{label}-{}",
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

impl Drop for WatchTestEnv {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

async fn spawn_helper(env: &WatchTestEnv) -> (tokio::process::Child, HelperClient) {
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
    (child, client)
}

async fn next_watch_event_for(
    rx: &mut broadcast::Receiver<HelperEvent>,
    watch_id: &str,
    timeout: Duration,
) -> Option<FsWatchEvent> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return None;
        }
        match tokio::time::timeout(remaining, rx.recv()).await {
            Ok(Ok(HelperEvent::FsWatch {
                watch_id: wid,
                payload,
            })) if wid == watch_id => return Some(payload),
            Ok(Ok(HelperEvent::FsWatchOverflowRescan { watch_id: wid })) if wid == watch_id => {
                return Some(FsWatchEvent {
                    kind: FsWatchEventKind::Rescan,
                    paths: Vec::new(),
                });
            }
            Ok(Ok(_)) => continue,
            Ok(Err(broadcast::error::RecvError::Lagged(_))) => {
                return Some(FsWatchEvent {
                    kind: FsWatchEventKind::Rescan,
                    paths: Vec::new(),
                });
            }
            Ok(Err(broadcast::error::RecvError::Closed)) | Err(_) => return None,
        }
    }
}

#[tokio::test]
async fn watch_file_and_folder_events_cas_conflict_update_stop_and_eof() {
    let env = WatchTestEnv::new("lifecycle");
    let src = env.project_root.join("src");
    std::fs::create_dir_all(&src).unwrap();
    std::fs::write(src.join("open.rs"), "fn v1() {}\n").unwrap();

    let (mut child, client) = spawn_helper(&env).await;
    let mut events_rx = client.subscribe_events();
    let root_str = env.project_root.to_string_lossy().into_owned();

    // Path escape must be rejected with PathOutsideRoot.
    let err = client
        .request(ControlRequest::FsWatchStart {
            root: root_str.clone(),
            paths: vec!["../escape".to_string()],
        })
        .await
        .expect_err("path escape should fail");
    assert!(
        matches!(err, HelperClientError::Remote(HelperWireError::PathOutsideRoot { .. })),
        "expected PathOutsideRoot, got {err:?}"
    );

    // Read initial content + sha256 of open.rs.
    let initial_sha = match client
        .request(ControlRequest::FsReadText {
            root: root_str.clone(),
            rel_path: "src/open.rs".to_string(),
            max_bytes: None,
        })
        .await
        .expect("read open.rs")
    {
        ControlResponse::FsReadText(r) => r.sha256,
        other => panic!("unexpected response: {other:?}"),
    };

    // Start watching folder "src" and open file "src/open.rs".
    let watch = match client
        .request(ControlRequest::FsWatchStart {
            root: root_str.clone(),
            paths: vec!["src".to_string(), "src/open.rs".to_string()],
        })
        .await
        .expect("start watch")
    {
        ControlResponse::FsWatch(resp) => resp,
        other => panic!("unexpected response: {other:?}"),
    };

    // Drain any retroactive macOS FSEvents from fixture setup before mutating.
    while next_watch_event_for(&mut events_rx, &watch.watch_id, Duration::from_millis(250))
        .await
        .is_some()
    {}

    // 1. External modification triggers watch event -> clean reload sees new hash,
    //    and stale CAS write returns FileConflict with current_hash.
    std::fs::write(src.join("open.rs"), "fn v2() {}\n").unwrap();
    let ev = next_watch_event_for(&mut events_rx, &watch.watch_id, Duration::from_secs(3))
        .await
        .expect("expected modify event for src/open.rs");
    assert!(
        matches!(ev.kind, FsWatchEventKind::Changed | FsWatchEventKind::Created),
        "unexpected kind: {ev:?}"
    );
    assert!(ev.paths.contains(&"src/open.rs".to_string()), "ev={ev:?}");

    let reloaded = match client
        .request(ControlRequest::FsReadText {
            root: root_str.clone(),
            rel_path: "src/open.rs".to_string(),
            max_bytes: None,
        })
        .await
        .expect("reload open.rs")
    {
        ControlResponse::FsReadText(r) => r,
        other => panic!("unexpected response: {other:?}"),
    };
    assert_eq!(reloaded.content, "fn v2() {}\n");
    assert_ne!(reloaded.sha256, initial_sha);

    let conflict = client
        .request(ControlRequest::FsWriteTextCas {
            root: root_str.clone(),
            rel_path: "src/open.rs".to_string(),
            content: "fn dirty_local() {}\n".to_string(),
            expected_sha256: Some(initial_sha),
        })
        .await
        .expect_err("stale CAS write must fail");
    assert!(
        matches!(
            conflict,
            HelperClientError::Remote(HelperWireError::FileConflict {
                current_hash: Some(ref hash),
                ..
            }) if hash == &reloaded.sha256
        ),
        "expected FileConflict with current_hash={}, got {conflict:?}",
        reloaded.sha256
    );

    // 2. File creation and deletion in watched folder emit Created and Removed events.
    std::fs::write(src.join("added.txt"), "hello\n").unwrap();
    let created = next_watch_event_for(&mut events_rx, &watch.watch_id, Duration::from_secs(3))
        .await
        .expect("expected create event for src/added.txt");
    assert!(
        created.paths.contains(&"src/added.txt".to_string()),
        "created={created:?}"
    );

    std::fs::remove_file(src.join("added.txt")).unwrap();
    let removed = next_watch_event_for(&mut events_rx, &watch.watch_id, Duration::from_secs(3))
        .await
        .expect("expected remove event for src/added.txt");
    assert_eq!(removed.kind, FsWatchEventKind::Removed);
    assert!(
        removed.paths.contains(&"src/added.txt".to_string()),
        "removed={removed:?}"
    );

    // 3. FsWatchUpdate narrows scope to open.rs only: sibling edits are ignored.
    let update = client
        .request(ControlRequest::FsWatchUpdate {
            watch_id: watch.watch_id.clone(),
            paths: vec!["src/open.rs".to_string()],
        })
        .await
        .expect("update watch");
    assert!(matches!(update, ControlResponse::Ok));

    std::fs::write(src.join("ignored.txt"), "nope\n").unwrap();
    assert!(
        next_watch_event_for(&mut events_rx, &watch.watch_id, Duration::from_millis(350))
            .await
            .is_none(),
        "sibling file outside narrowed watch scope must not emit events"
    );

    // 4. FsWatchStop stops events and subsequent stop returns WatchNotFound.
    let stop = client
        .request(ControlRequest::FsWatchStop {
            watch_id: watch.watch_id.clone(),
        })
        .await
        .expect("stop watch");
    assert!(matches!(stop, ControlResponse::Ok));

    std::fs::write(src.join("open.rs"), "fn v3() {}\n").unwrap();
    assert!(
        next_watch_event_for(&mut events_rx, &watch.watch_id, Duration::from_millis(350))
            .await
            .is_none(),
        "stopped watch must not emit events"
    );

    let stop_again = client
        .request(ControlRequest::FsWatchStop {
            watch_id: watch.watch_id.clone(),
        })
        .await
        .expect_err("stopping unknown watch should fail");
    assert!(
        matches!(stop_again, HelperClientError::Remote(HelperWireError::WatchNotFound { .. })),
        "expected WatchNotFound, got {stop_again:?}"
    );

    // 5. Start another watch, then close stdin (drop client): helper drops watches and exits 0.
    let _active = client
        .request(ControlRequest::FsWatchStart {
            root: root_str,
            paths: vec!["src".to_string()],
        })
        .await
        .expect("start watch before EOF");
    client.close();
    drop(client);

    let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .expect("helper did not exit promptly after stdin EOF")
        .expect("wait on helper");
    assert!(
        status.success(),
        "helper must exit 0 after dropping active watches on EOF, got {status:?}"
    );
}

#[tokio::test]
async fn watch_overflow_emits_explicit_rescan_signal() {
    let env = WatchTestEnv::new("overflow");
    let burst_dir = env.project_root.join("burst");
    std::fs::create_dir_all(&burst_dir).unwrap();

    let (mut child, client) = spawn_helper(&env).await;
    let mut events_rx = client.subscribe_events();
    let root_str = env.project_root.to_string_lossy().into_owned();

    let watch = match client
        .request(ControlRequest::FsWatchStart {
            root: root_str,
            paths: vec!["burst".to_string()],
        })
        .await
        .expect("start watch")
    {
        ControlResponse::FsWatch(resp) => resp,
        other => panic!("unexpected response: {other:?}"),
    };

    // Drain any retroactive macOS FSEvents from setup.
    while next_watch_event_for(&mut events_rx, &watch.watch_id, Duration::from_millis(250))
        .await
        .is_some()
    {}

    // Create more than MAX_PENDING_WATCH_PATHS distinct files in a single burst so the
    // debouncer overflows pending paths and emits an explicit Rescan event.
    let count = MAX_PENDING_WATCH_PATHS + 64;
    for i in 0..count {
        std::fs::write(burst_dir.join(format!("f-{i:04}.txt")), "x").unwrap();
    }

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut saw_rescan = false;
    while tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let Some(ev) = next_watch_event_for(&mut events_rx, &watch.watch_id, remaining).await
        else {
            break;
        };
        if ev.kind == FsWatchEventKind::Rescan {
            saw_rescan = true;
            break;
        }
    }
    assert!(
        saw_rescan,
        "watcher overflow must emit an explicit Rescan signal instead of silently dropping events"
    );

    client.close();
    drop(client);
    let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .expect("helper exit timeout")
        .expect("wait");
    assert!(status.success());
}

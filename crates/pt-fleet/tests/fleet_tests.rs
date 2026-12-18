use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use pt_bridge::{
    ArchiveSessionResponse, ArtifactKind, DiffFileStatus, DiffLineKind, JjDiffSide, JjDiffSpec,
    SessionLifecycleState, SshHostConfig, VfsNodeKind,
};
use pt_fleet::{
    get_jj_diff, jj_file_lines, FleetManager, LocalHostProvider, MockRemoteSession, MockSshRunner,
    SshHostProvider, DEFAULT_POLYTOKEN_BIN, MAX_JJ_FILE_LINES_PER_REQUEST,
};
use pt_sim::{ScriptedInterrogative, ScriptedTurn, SimConfig, SimDaemon};
use serde_json::json;
use tokio::net::TcpStream;
use uuid::Uuid;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("pt-fleet-{label}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&path).expect("create temp dir");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))
                .expect("chmod temp dir");
        }
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

struct PidGuard {
    pid: Option<u32>,
}

impl PidGuard {
    fn new(pid: u32) -> Self {
        Self { pid: Some(pid) }
    }

    fn disarm(&mut self) {
        self.pid = None;
    }
}

impl Drop for PidGuard {
    fn drop(&mut self) {
        if let Some(pid) = self.pid {
            unsafe {
                libc::kill(pid as libc::pid_t, libc::SIGKILL);
            }
        }
    }
}

#[tokio::test]
async fn local_discovery_historical_search_and_archive_rejection_with_sim_daemon() {
    let temp = TempDir::new("discover");
    let data_dir = temp.path().join("data");
    let sessions_v1 = data_dir.join("sessions-v1");
    let project_dir = temp.path().join("fleet-project");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
    std::fs::create_dir_all(&project_dir).expect("project dir");

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simfleet1")
            .with_project_path(project_dir.to_string_lossy())
            .with_title("Fleet discovery"),
    )
    .await
    .expect("starts simulator");
    let session_dir = handle
        .write_session_files(&sessions_v1)
        .expect("writes session files");
    let scratch = session_dir.join("scratch");
    std::fs::create_dir_all(scratch.join("nested")).expect("scratch dir");
    std::fs::write(scratch.join("report.html"), "<h1>report</h1>").expect("write html");
    std::fs::write(scratch.join("notes.md"), "# notes\n").expect("write md");
    std::fs::write(scratch.join("diagram.mmd"), "graph TD\n").expect("write mmd");
    std::fs::write(scratch.join("nested/pic.png"), [1u8, 2, 3]).expect("write png");

    let stopped_dir = sessions_v1.join("000002-stopped");
    std::fs::create_dir_all(&stopped_dir).expect("stopped dir");
    std::fs::write(
        stopped_dir.join("session.json"),
        serde_json::to_vec(&json!({
            "version": 2,
            "session_id": "000002-stopped",
            "project_path": "/tmp/other-project",
            "created_at": "2026-12-13T10:00:00Z",
            "last_activity_at": "2026-12-13T10:00:00Z",
            "inferred_title": "Other historical project",
            "starred": true,
        }))
        .expect("serialize session json"),
    )
    .expect("write stopped session");

    let provider = LocalHostProvider::with_default_bin(&data_dir);
    let discovered = provider.discover_sessions().await.expect("discovers");
    assert_eq!(discovered.len(), 2);
    let live = discovered
        .iter()
        .find(|session| session.session_id() == "0simfleet1")
        .expect("live session discovered");
    assert_eq!(live.summary.lifecycle, SessionLifecycleState::Live);
    assert_eq!(live.summary.title, "Fleet discovery");
    assert_eq!(live.summary.host_id, "local");
    assert_eq!(live.summary.session_key, "local:0simfleet1");
    assert_eq!(live.artifacts.len(), 4);
    assert!(live.artifacts.iter().any(|artifact| {
        artifact.kind == ArtifactKind::Html && artifact.artifact_key == "report.html"
    }));
    assert!(live
        .artifacts
        .iter()
        .any(|artifact| artifact.kind == ArtifactKind::Markdown));
    assert!(live
        .artifacts
        .iter()
        .any(|artifact| artifact.kind == ArtifactKind::Mermaid));
    assert!(live.artifacts.iter().any(|artifact| {
        artifact.kind == ArtifactKind::Image && artifact.artifact_key == "nested/pic.png"
    }));
    let token = live.token.as_ref().expect("token loaded");
    assert_eq!(format!("{token:?}"), "<redacted>");
    let stopped = discovered
        .iter()
        .find(|session| session.session_id() == "000002-stopped")
        .expect("stopped session discovered");
    assert_eq!(stopped.summary.lifecycle, SessionLifecycleState::Stopped);

    let historical = provider
        .list_historical_sessions(None, None)
        .await
        .expect("historical");
    assert_eq!(historical.len(), 2);
    let matching = provider
        .list_historical_sessions(Some("fleet"), Some(10))
        .await
        .expect("query");
    assert_eq!(matching.len(), 1);
    assert_eq!(matching[0].session_id, "0simfleet1");
    assert!(matching[0].is_live);
    let fuzzy = provider
        .list_historical_sessions(Some("othr hist"), Some(10))
        .await
        .expect("fuzzy query");
    assert!(fuzzy
        .iter()
        .any(|entry| entry.session_id == "000002-stopped"));
    let limited = provider
        .list_historical_sessions(None, Some(1))
        .await
        .expect("limit");
    assert_eq!(limited.len(), 1);

    // Create active work on the live simulator and verify archive risk/refusal.
    let controller = handle.controller();
    controller.run_scripted_turn(
        ScriptedTurn::default()
            .with_prose("Streaming...")
            .leave_open(),
    );
    controller.register_interrogative(
        ScriptedInterrogative::confirmation("Archive while busy?").with_id("int-fleet"),
    );
    controller.add_job("job-1", "shell", "running", "partial output");
    controller.add_job("svc-1", "service", "running", "service output");

    let mut manager = FleetManager::new(provider.clone());
    let sessions = manager.refresh_from_local().await.expect("refresh");
    assert_eq!(sessions.len(), 1);
    let session_key = sessions[0].session_key.clone();

    let risk = manager
        .compute_archive_risk(&session_key)
        .await
        .expect("risk");
    assert!(risk.requires_double_confirm);
    assert!(risk.at_risk_items.iter().any(|item| item == "active turn"));
    assert!(risk
        .at_risk_items
        .iter()
        .any(|item| item.contains("pending interrogative")));
    assert!(risk
        .at_risk_items
        .iter()
        .any(|item| item.contains("running job")));
    assert!(risk
        .at_risk_items
        .iter()
        .any(|item| item.contains("active service")));

    let response = manager
        .archive_session(&session_key, false)
        .await
        .expect("archive response");
    match response {
        ArchiveSessionResponse::ActiveWorkUnconfirmed {
            reason,
            archive_risk,
            session,
        } => {
            assert_eq!(
                reason,
                pt_bridge::ArchiveRejectReason::ActiveWorkUnconfirmed
            );
            assert!(archive_risk.requires_double_confirm);
            assert_eq!(session.lifecycle, SessionLifecycleState::Live);
        }
        other => panic!("expected rejection, got {other:?}"),
    }
    assert_eq!(manager.sessions().len(), 1);
    assert!(manager.archived_recent().is_empty());
    assert_eq!(
        live.daemon_client()
            .expect("client")
            .get_health()
            .await
            .expect("daemon still healthy")
            .session_id,
        "0simfleet1"
    );

    handle.shutdown().await;
}

#[tokio::test]
async fn archive_already_stopped_session_is_immediate_and_undo_restores_stopped_row() {
    let temp = TempDir::new("stopped-archive");
    let data_dir = temp.path().join("data");
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1).expect("sessions dir");
    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simfleet2")
            .with_title("Already stopped"),
    )
    .await
    .expect("starts simulator");
    handle
        .write_session_files(&sessions_v1)
        .expect("writes session files");
    handle.shutdown().await;

    let provider = LocalHostProvider::with_default_bin(&data_dir);
    let discovered = provider
        .discover_session_by_id("0simfleet2")
        .await
        .expect("discover")
        .expect("session exists");
    assert_eq!(discovered.summary.lifecycle, SessionLifecycleState::Stopped);

    let mut manager = FleetManager::new(provider);
    let key = discovered.summary.session_key.clone();
    manager.upsert_discovered(discovered);
    let response = manager
        .archive_session(&key, false)
        .await
        .expect("archive");
    let archived = match response {
        ArchiveSessionResponse::Accepted {
            archived,
            sessions,
            archived_recent,
        } => {
            assert_eq!(archived.stop_outcome, pt_bridge::ArchiveStopOutcome::Stopped);
            assert!(sessions.is_empty());
            assert_eq!(archived_recent.len(), 1);
            archived
        }
        other => panic!("expected accepted archive, got {other:?}"),
    };
    assert!(manager.sessions().is_empty());

    let undo = manager
        .undo_archive_session(&archived.undo_token)
        .await
        .expect("undo");
    assert_eq!(
        undo.restored_session.lifecycle,
        SessionLifecycleState::Stopped
    );
    assert_eq!(undo.restored_session.session_key, key);
    assert_eq!(undo.sessions.len(), 1);
    assert!(undo.archived_recent.is_empty());
    assert!(!undo.restored_session.activity.turn_in_flight);
}

#[tokio::test]
async fn mock_ssh_discovery_keeps_tokens_in_memory_and_forwards_tunnels() {
    let temp = TempDir::new("mock-ssh");
    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("0simremote1")
            .with_title("Remote simulator"),
    )
    .await
    .expect("starts simulator");
    let mock = Arc::new(MockSshRunner::new());
    let token = handle.token().to_string();
    let remote = MockRemoteSession::new("000001-remote", "/remote/project", 4000, token.clone())
        .with_title("Remote session title")
        .with_starred(true);
    mock.add_session("testhost", remote);
    mock.set_tunnel_port("testhost", 4000, handle.addr().port());

    let config = SshHostConfig {
        alias: "testhost".to_string(),
        polytoken_bin: Some("/remote/bin/polytoken".to_string()),
        data_path: Some("/remote/data".to_string()),
    };
    let provider = SshHostProvider::new(config, mock.clone());
    let sessions = provider.discover_sessions().await.expect("discover");
    assert_eq!(sessions.len(), 1);
    let session = &sessions[0];
    assert_eq!(session.session_id(), "000001-remote");
    assert_eq!(session.host_id, "testhost");
    assert_eq!(session.summary.title, "Remote session title");
    assert!(session.summary.starred);
    assert_eq!(
        session.summary.remote_host_label.as_deref(),
        Some("testhost")
    );
    assert_eq!(session.summary.lifecycle, SessionLifecycleState::Live);
    assert_eq!(session.port(), Some(4000));
    let loaded_token = session.token().expect("remote token in RAM");
    assert_eq!(format!("{loaded_token:?}"), "<redacted>");
    assert_eq!(loaded_token.expose(), token);

    // Discovery and tunnel setup must not write remote credentials to local disk.
    let local_files: Vec<_> = std::fs::read_dir(temp.path())
        .expect("read local temp")
        .collect();
    assert!(local_files.is_empty(), "local temp dir must remain empty");

    let (client, tunnel) = provider
        .daemon_client_for(session)
        .await
        .expect("connect through tunnel");
    let health = client.get_health().await.expect("health via tunnel");
    assert_eq!(health.session_id, "0simremote1");
    let sync = client.get_sync().await.expect("sync via tunnel");
    assert_eq!(sync.value.version, 1);
    let state = client.get_state().await.expect("state via tunnel");
    assert_eq!(state.value.active_facet, "execute");
    assert!(tunnel.local_port() > 0);
    assert!(std::fs::read_dir(temp.path())
        .expect("read local temp")
        .next()
        .is_none());

    // Dropping/closing the tunnel kills forwarding.
    let old_port = tunnel.local_port();
    tunnel.close().await;
    assert!(TcpStream::connect(("127.0.0.1", old_port)).await.is_err());

    // A simulated transient tunnel failure recovers on retry.
    mock.fail_next_tunnels("testhost", 1);
    let (client_recovered, tunnel_recovered) = provider
        .daemon_client_for(session)
        .await
        .expect("tunnel recovery");
    let health = tokio::time::timeout(Duration::from_secs(5), client_recovered.get_health())
        .await
        .expect("tunnel recovery timeout")
        .expect("health after tunnel retry");
    assert_eq!(health.session_id, "0simremote1");
    tunnel_recovered.close().await;

    // Remote jj diff routes through the SshRunner and parses the diff.
    mock.set_jj_diff(
        "testhost",
        "diff --git a/a.txt b/a.txt\nindex 1111111111..2222222222 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n line1\n-old\n+new\n",
    );
    let document = provider
        .jj_diff("/remote/project", &JjDiffSpec::WorkingCopy, None)
        .await
        .expect("remote jj diff");
    assert_eq!(document.spec_label, "working copy (@)");
    assert_eq!(document.files.len(), 1);
    let file = &document.files[0];
    assert_eq!(file.path, "a.txt");
    assert_eq!(file.status, DiffFileStatus::Modified);
    assert_eq!(file.additions, 1);
    assert_eq!(file.deletions, 1);
    assert_eq!(file.hunks[0].lines.len(), 3);
    assert_eq!(file.hunks[0].lines[2].kind, DiffLineKind::Add);
    assert_eq!(file.hunks[0].lines[2].new_line, Some(2));

    // Remote jj file show routes through SshRunner and slices the requested line range.
    mock.set_jj_file("testhost", "a.txt", "line1\nline2\nline3\nline4\nline5\n");
    let slice = provider
        .jj_file_lines(
            "/remote/project",
            &JjDiffSpec::WorkingCopy,
            JjDiffSide::New,
            "a.txt",
            2..=4,
        )
        .await
        .expect("remote jj file lines");
    assert_eq!(slice.path, "a.txt");
    assert_eq!(slice.lines, vec!["line2", "line3", "line4"]);
    assert_eq!(slice.total_lines, 5);
    assert!(slice.has_more);
    assert!(!slice.truncated);

    handle.shutdown().await;
}

#[tokio::test]
async fn ssh_alias_validation_rejects_flag_like_alias() {
    let mock = Arc::new(MockSshRunner::new());
    let provider = SshHostProvider::new(
        SshHostConfig {
            alias: "-oProxyCommand=bad".to_string(),
            polytoken_bin: None,
            data_path: None,
        },
        mock,
    );
    let error = provider
        .discover_sessions()
        .await
        .expect_err("unsafe alias rejected");
    assert!(matches!(error, pt_fleet::FleetError::InvalidArgument(_)));
}

async fn run_jj(repo: &Path, args: &[&str]) -> String {
    let output = tokio::process::Command::new("jj")
        .args(args)
        .current_dir(repo)
        .output()
        .await
        .expect("spawn jj");
    assert!(
        output.status.success(),
        "jj {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn find_file<'a>(
    document: &'a pt_bridge::JjDiffDocument,
    path: &str,
) -> &'a pt_bridge::JjDiffFile {
    document
        .files
        .iter()
        .find(|file| file.path == path)
        .unwrap_or_else(|| panic!("missing diff file {path}"))
}

#[tokio::test]
async fn jj_diff_real_repository_working_copy_revision_and_range() {
    let temp = TempDir::new("jj");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(&repo).expect("repo dir");
    std::fs::write(repo.join("a.txt"), "line1\nline2\nline3\n").expect("write a.txt");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["describe", "-m", "first"]).await;
    let first_commit = run_jj(
        &repo,
        &[
            "--no-pager",
            "log",
            "--no-graph",
            "-r",
            "@",
            "-T",
            "commit_id",
        ],
    )
    .await;
    assert!(!first_commit.is_empty());
    run_jj(&repo, &["new"]).await;

    std::fs::write(
        repo.join("a.txt"),
        "line1\nline2 changed\nline3\nline4\n",
    )
    .expect("modify a.txt");
    std::fs::write(repo.join("b.txt"), "new\n").expect("write b.txt");

    let working = get_jj_diff(&repo, &JjDiffSpec::WorkingCopy, None)
        .await
        .expect("working copy diff");
    assert_eq!(working.spec_label, "working copy (@)");
    assert_eq!(working.files.len(), 2);
    let a_file = find_file(&working, "a.txt");
    assert_eq!(a_file.status, DiffFileStatus::Modified);
    assert_eq!(a_file.additions, 2);
    assert_eq!(a_file.deletions, 1);
    assert_eq!(a_file.hunks.len(), 1);
    assert!(a_file.hunks[0].header.starts_with("@@ -1,3 +1,4 @@"));
    let lines = &a_file.hunks[0].lines;
    assert_eq!(lines.len(), 5);
    assert_eq!(
        (
            lines[0].kind,
            lines[0].old_line,
            lines[0].new_line,
            lines[0].text.as_str()
        ),
        (DiffLineKind::Context, Some(1), Some(1), "line1")
    );
    assert_eq!(
        (
            lines[1].kind,
            lines[1].old_line,
            lines[1].new_line,
            lines[1].text.as_str()
        ),
        (DiffLineKind::Del, Some(2), None, "line2")
    );
    assert_eq!(
        (
            lines[2].kind,
            lines[2].old_line,
            lines[2].new_line,
            lines[2].text.as_str()
        ),
        (DiffLineKind::Add, None, Some(2), "line2 changed")
    );
    assert_eq!(
        (
            lines[3].kind,
            lines[3].old_line,
            lines[3].new_line,
            lines[3].text.as_str()
        ),
        (DiffLineKind::Context, Some(3), Some(3), "line3")
    );
    assert_eq!(
        (
            lines[4].kind,
            lines[4].old_line,
            lines[4].new_line,
            lines[4].text.as_str()
        ),
        (DiffLineKind::Add, None, Some(4), "line4")
    );

    let b_file = find_file(&working, "b.txt");
    assert_eq!(b_file.status, DiffFileStatus::Added);
    assert_eq!(b_file.additions, 1);
    assert_eq!(b_file.deletions, 0);
    assert!(b_file.hunks[0].header.starts_with("@@ -0,0 +1,1 @@"));
    assert_eq!(b_file.hunks[0].lines.len(), 1);
    assert_eq!(b_file.hunks[0].lines[0].kind, DiffLineKind::Add);
    assert_eq!(b_file.hunks[0].lines[0].old_line, None);
    assert_eq!(b_file.hunks[0].lines[0].new_line, Some(1));
    assert_eq!(b_file.hunks[0].lines[0].text, "new");

    let revision = get_jj_diff(
        &repo,
        &JjDiffSpec::Revision {
            rev: first_commit.clone(),
        },
        None,
    )
    .await
    .expect("revision diff");
    assert_eq!(revision.spec_label, first_commit);
    assert_eq!(revision.files.len(), 1);
    let rev_a = find_file(&revision, "a.txt");
    assert_eq!(rev_a.status, DiffFileStatus::Added);
    assert_eq!(rev_a.additions, 3);
    assert_eq!(rev_a.deletions, 0);
    assert_eq!(rev_a.hunks[0].lines.len(), 3);
    assert_eq!(rev_a.hunks[0].lines[0].new_line, Some(1));
    assert_eq!(rev_a.hunks[0].lines[0].text, "line1");
    assert_eq!(rev_a.hunks[0].lines[1].new_line, Some(2));
    assert_eq!(rev_a.hunks[0].lines[1].text, "line2");
    assert_eq!(rev_a.hunks[0].lines[2].new_line, Some(3));
    assert_eq!(rev_a.hunks[0].lines[2].text, "line3");

    let range = get_jj_diff(
        &repo,
        &JjDiffSpec::Range {
            from: first_commit.clone(),
            to: "@".to_string(),
        },
        None,
    )
    .await
    .expect("range diff");
    assert_eq!(range.spec_label, format!("{first_commit}..@"));
    assert_eq!(range.files.len(), 2);
    let range_a = find_file(&range, "a.txt");
    assert_eq!(range_a.status, DiffFileStatus::Modified);
    assert_eq!(range_a.additions, 2);
    assert_eq!(range_a.deletions, 1);
    assert_eq!(
        find_file(&range, "b.txt").status,
        DiffFileStatus::Added
    );

    let filtered = get_jj_diff(
        &repo,
        &JjDiffSpec::WorkingCopy,
        Some(&["a.txt".to_string()]),
    )
    .await
    .expect("path filter");
    assert_eq!(filtered.files.len(), 1);
    assert_eq!(filtered.files[0].path, "a.txt");

    for bad_spec in [
        JjDiffSpec::Revision {
            rev: String::new(),
        },
        JjDiffSpec::Revision {
            rev: "-r".to_string(),
        },
        JjDiffSpec::Revision {
            rev: "bad\0rev".to_string(),
        },
        JjDiffSpec::Range {
            from: "ok".to_string(),
            to: "-bad".to_string(),
        },
    ] {
        let error = get_jj_diff(&repo, &bad_spec, None)
            .await
            .expect_err("unsafe revision rejected");
        assert!(matches!(error, pt_fleet::FleetError::InvalidArgument(_)));
    }
    let error = get_jj_diff(
        &repo,
        &JjDiffSpec::WorkingCopy,
        Some(&["-bad-path".to_string()]),
    )
    .await
    .expect_err("unsafe path rejected");
    assert!(matches!(error, pt_fleet::FleetError::InvalidArgument(_)));
}

#[tokio::test]
async fn jj_file_lines_real_repository_slicing_clamping_and_validation() {
    let temp = TempDir::new("jj-file-lines");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).expect("src dir");

    let base_content: String = (1..=250).map(|i| format!("base-line-{i}\n")).collect();
    std::fs::write(repo.join("src/long.txt"), &base_content).expect("write base");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["describe", "-m", "base"]).await;
    run_jj(&repo, &["new"]).await;

    let updated_content: String = (1..=250)
        .map(|i| {
            if i == 10 {
                "updated-line-10\n".to_string()
            } else {
                format!("base-line-{i}\n")
            }
        })
        .collect();
    std::fs::write(repo.join("src/long.txt"), &updated_content).expect("write updated");

    // Happy path: new side working copy slice
    let slice_new = jj_file_lines(&repo, &JjDiffSpec::WorkingCopy, JjDiffSide::New, "src/long.txt", 9, 12)
        .await
        .expect("new slice");
    assert_eq!(slice_new.path, "src/long.txt");
    assert_eq!(slice_new.start_line, 9);
    assert_eq!(slice_new.end_line, 12);
    assert_eq!(slice_new.total_lines, 250);
    assert!(!slice_new.truncated);
    assert!(slice_new.has_more);
    assert_eq!(
        slice_new.lines,
        vec!["base-line-9", "updated-line-10", "base-line-11", "base-line-12"]
    );

    // Old side of working copy reads parent (@-)
    let slice_old = jj_file_lines(&repo, &JjDiffSpec::WorkingCopy, JjDiffSide::Old, "src/long.txt", 10, 10)
        .await
        .expect("old slice");
    assert_eq!(slice_old.lines, vec!["base-line-10"]);

    // Clamping at EOF
    let clamped = jj_file_lines(&repo, &JjDiffSpec::WorkingCopy, JjDiffSide::New, "src/long.txt", 248, 300)
        .await
        .expect("eof clamp");
    assert_eq!(clamped.start_line, 248);
    assert_eq!(clamped.end_line, 250);
    assert_eq!(clamped.lines, vec!["base-line-248", "base-line-249", "base-line-250"]);
    assert!(!clamped.truncated);
    assert!(!clamped.has_more);

    // Beyond EOF returns empty slice cleanly
    let past_eof = jj_file_lines(&repo, &JjDiffSpec::WorkingCopy, JjDiffSide::New, "src/long.txt", 300, 310)
        .await
        .expect("past eof");
    assert!(past_eof.lines.is_empty());
    assert_eq!(past_eof.total_lines, 250);
    assert!(!past_eof.has_more);

    // Per-request line cap (200 lines)
    let capped = jj_file_lines(&repo, &JjDiffSpec::WorkingCopy, JjDiffSide::New, "src/long.txt", 1, 250)
        .await
        .expect("capped slice");
    assert_eq!(capped.lines.len() as u32, MAX_JJ_FILE_LINES_PER_REQUEST);
    assert_eq!(capped.end_line, MAX_JJ_FILE_LINES_PER_REQUEST);
    assert!(capped.truncated);
    assert!(capped.has_more);

    // Missing file and invalid revspec return CommandFailed
    let missing = jj_file_lines(&repo, &JjDiffSpec::WorkingCopy, JjDiffSide::New, "src/does_not_exist.txt", 1, 5)
        .await
        .expect_err("missing file error");
    assert!(matches!(missing, pt_fleet::FleetError::CommandFailed { .. }));

    let bad_rev = jj_file_lines(
        &repo,
        &JjDiffSpec::Revision { rev: "nonexistent_rev_xyz".to_string() },
        JjDiffSide::New,
        "src/long.txt",
        1,
        5,
    )
    .await
    .expect_err("bad rev error");
    assert!(matches!(bad_rev, pt_fleet::FleetError::CommandFailed { .. }));

    // Path traversal, absolute path, flag-like path, NUL byte, and invalid ranges rejected
    for bad_path in ["../secret.txt", "src/../secret.txt", "/etc/passwd", "-r", "bad\0path", ""] {
        let err = jj_file_lines(&repo, &JjDiffSpec::WorkingCopy, JjDiffSide::New, bad_path, 1, 5)
            .await
            .expect_err("bad path rejected");
        assert!(
            matches!(err, pt_fleet::FleetError::InvalidArgument(_)),
            "expected InvalidArgument for {bad_path:?}, got {err:?}"
        );
    }
    for (s, e) in [(0, 5), (5, 4)] {
        let err = jj_file_lines(&repo, &JjDiffSpec::WorkingCopy, JjDiffSide::New, "src/long.txt", s, e)
            .await
            .expect_err("bad range rejected");
        assert!(matches!(err, pt_fleet::FleetError::InvalidArgument(_)));
    }
}

#[test]
fn parser_handles_add_delete_rename_and_multi_hunk_diffs() {
    let raw = "\
diff --git a/src/lib.rs b/src/lib.rs
index 1..2 100644
--- a/src/lib.rs
+++ b/src/lib.rs
@@ -1,2 +1,2 @@ fn one()
-let a = 1;
+let a = 2;
 context
@@ -10,1 +10,1 @@ fn two()
-old
+new
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
--- a/gone.txt
+++ /dev/null
@@ -1,1 +0,0 @@
-bye
diff --git a/old.txt b/new.txt
similarity index 90%
rename from old.txt
rename to new.txt
";
    let document = pt_fleet::parse_git_unified_diff("test", raw);
    assert_eq!(document.files.len(), 3);
    let lib = find_file(&document, "src/lib.rs");
    assert_eq!(lib.status, DiffFileStatus::Modified);
    assert_eq!(lib.additions, 2);
    assert_eq!(lib.deletions, 2);
    assert_eq!(lib.hunks.len(), 2);
    assert_eq!(lib.hunks[1].lines[0].old_line, Some(10));
    assert_eq!(lib.hunks[1].lines[1].new_line, Some(10));
    let gone = find_file(&document, "gone.txt");
    assert_eq!(gone.status, DiffFileStatus::Deleted);
    assert_eq!(gone.deletions, 1);
    let renamed = find_file(&document, "new.txt");
    assert_eq!(renamed.status, DiffFileStatus::Renamed);
    assert_eq!(renamed.old_path.as_deref(), Some("old.txt"));
}

fn write_credential(base: &Path, token: &str) -> PathBuf {
    let cred_dir = base.join("cred");
    std::fs::create_dir_all(&cred_dir).expect("cred dir");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&cred_dir, std::fs::Permissions::from_mode(0o700))
            .expect("chmod cred dir");
    }
    let cred_path = cred_dir.join("credential.json");
    std::fs::write(
        &cred_path,
        serde_json::to_vec_pretty(&json!({
            "version": 1,
            "kind": "polytoken-daemon-credential",
            "token": token,
        }))
        .expect("credential json"),
    )
    .expect("write credential");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&cred_path, std::fs::Permissions::from_mode(0o600))
            .expect("chmod credential");
    }
    cred_path
}

#[tokio::test]
async fn real_polytoken_daemon_endpoints_and_verified_terminate_via_fleet() {
    let temp = TempDir::new("real-daemon");
    let base = temp.path();
    let data_dir = base.join("data");
    let sessions_base = data_dir.join("sessions");
    let logs = base.join("logs");
    let project = base.join("project");
    let global_config = base.join("global-config");
    let auth = base.join("auth");
    let home = base.join("home");
    let xdg_data = base.join("xdg-data");
    let xdg_config = base.join("xdg-config");
    for dir in [
        &data_dir,
        &logs,
        &project,
        &global_config,
        &auth,
        &home,
        &xdg_data,
        &xdg_config,
    ] {
        std::fs::create_dir_all(dir).expect("create temp subdir");
    }
    let token = format!(
        "{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let credential_path = write_credential(base, &token);
    std::fs::write(
        global_config.join("config.yaml"),
        "version: 4\nproviders:\n  testprov:\n    kind:\n      type: custom_open_ai_compatible\n    url: http://127.0.0.1:1\n    protocol: test\n    auth:\n      type: no_auth\n    test:\n      default: error\nmodels:\n  testmodel:\n    provider: testprov\n    provider_name: testmodel\n    class: full\n    max_tokens: 1000\n    context_window: 10000\n",
    )
    .expect("write config");

    let mut command = tokio::process::Command::new(DEFAULT_POLYTOKEN_BIN);
    command
        .args([
            "daemon",
            "--harness-type",
            "pt-fleet-test",
            "--project-dir",
            project.to_str().expect("project path"),
            "--sessions-dir",
            sessions_base.to_str().expect("sessions path"),
            "--log-dir",
            logs.to_str().expect("logs path"),
            "--global-config-dir",
            global_config.to_str().expect("global config path"),
            "--auth-dir",
            auth.to_str().expect("auth path"),
            "--session-id",
            "000001-test",
            "--credential-file",
            credential_path.to_str().expect("credential path"),
        ])
        .env("POLYTOKEN_DATA_PATH", &data_dir)
        .env("XDG_DATA_HOME", &xdg_data)
        .env("XDG_CONFIG_HOME", &xdg_config)
        .env("HOME", &home)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = command.spawn().expect("spawn polytoken daemon");
    let pid = child.id().expect("daemon pid");
    let mut pid_guard = PidGuard::new(pid);

    let provider = LocalHostProvider::with_default_bin(&data_dir);
    let deadline = Instant::now() + Duration::from_secs(12);
    let discovered = loop {
        if let Some(status) = child.try_wait().expect("try_wait") {
            panic!("daemon exited before becoming ready: {status}");
        }
        if let Ok(Some(discovered)) = provider.discover_session_by_id("000001-test").await {
            if discovered.summary.lifecycle == SessionLifecycleState::Live {
                break discovered;
            }
        }
        assert!(
            Instant::now() < deadline,
            "daemon did not become healthy in time"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let wait_handle = tokio::spawn(async move { child.wait().await });

    assert_eq!(discovered.summary.session_id, "000001-test");
    assert_eq!(discovered.summary.host_id, "local");
    assert_eq!(discovered.summary.session_key, "local:000001-test");
    let session_key = discovered.summary.session_key.clone();
    let client = discovered.daemon_client().expect("daemon client");

    let sync = client.get_sync().await.expect("sync");
    assert_eq!(sync.value.version, 1);
    assert!(!sync.value.daemon_epoch.is_empty());
    assert_eq!(sync.value.selections.facet, "execute");
    assert!(
        sync.diagnostics.is_empty(),
        "sync diagnostics: {:?}",
        sync.diagnostics
    );

    let state = client.get_state().await.expect("state");
    assert_eq!(state.value.active_facet, "execute");
    assert!(!state.value.turn_in_flight);
    assert!(
        state.diagnostics.is_empty(),
        "state diagnostics: {:?}",
        state.diagnostics
    );

    let catalog = client.get_daemon_state().await.expect("daemon-state");
    assert!(!catalog.value.facets.is_empty());
    assert!(!catalog.value.models.is_empty());
    assert!(
        catalog.diagnostics.is_empty(),
        "catalog diagnostics: {:?}",
        catalog.diagnostics
    );

    let vfs_root = client.get_vfs(None).await.expect("vfs root");
    assert!(vfs_root
        .entries
        .as_ref()
        .expect("entries")
        .iter()
        .any(|entry| entry.name == "themes" && entry.is_dir));

    let themes = client
        .get_vfs(Some("polytoken://themes"))
        .await
        .expect("vfs themes");
    assert!(themes
        .entries
        .as_ref()
        .expect("theme entries")
        .iter()
        .any(|entry| entry.name == "default.yaml" && !entry.is_dir));

    let default_theme = client
        .read_vfs("polytoken://themes/default.yaml")
        .await
        .expect("vfs default.yaml");
    assert_eq!(default_theme.kind, VfsNodeKind::File);
    assert!(default_theme
        .content
        .as_deref()
        .expect("theme content")
        .contains("Polytoken Default"));

    let history = client
        .get_history(Some("fresh"), None, Some(100))
        .await
        .expect("history");
    assert!(
        history.diagnostics.is_empty(),
        "history diagnostics: {:?}",
        history.diagnostics
    );
    assert!(history.value.items.iter().any(|item| matches!(
        item.body,
        pt_wire::PublicHistoryBodyV1::SessionLifecycle(_)
    )));

    let jobs = client.get_jobs().await.expect("jobs");
    assert!(jobs.is_empty());

    let title = client
        .set_title(Some("Wave 2 Real Daemon"))
        .await
        .expect("set title");
    assert_eq!(title["title"], "Wave 2 Real Daemon");
    let state = client.get_state().await.expect("state after title");
    assert_eq!(state.value.session_title, "Wave 2 Real Daemon");

    let star = client.toggle_star().await.expect("toggle star");
    assert!(star.starred);
    let state = client.get_state().await.expect("state after star");
    assert!(state.value.session_starred);

    // Archive through FleetManager: /terminate + verified health refusal and PID exit.
    let mut manager = FleetManager::new(LocalHostProvider::with_default_bin(&data_dir));
    let sessions = manager.refresh_from_local().await.expect("refresh local");
    assert!(sessions
        .iter()
        .any(|session| session.session_key == session_key));
    let response = manager
        .archive_session(&session_key, true)
        .await
        .expect("archive real daemon");
    let archived = match response {
        ArchiveSessionResponse::Accepted {
            archived,
            sessions,
            archived_recent,
        } => {
            assert_eq!(archived.stop_outcome, pt_bridge::ArchiveStopOutcome::Stopped);
            assert!(sessions.is_empty());
            assert_eq!(archived_recent.len(), 1);
            archived
        }
        other => panic!("expected accepted archive, got {other:?}"),
    };

    let exit_status = tokio::time::timeout(Duration::from_secs(5), wait_handle)
        .await
        .expect("daemon exit timeout")
        .expect("wait task join")
        .expect("daemon wait");
    assert!(exit_status.success(), "daemon exit status: {exit_status:?}");
    pid_guard.disarm();

    let after_stop = provider
        .discover_session_by_id("000001-test")
        .await
        .expect("discover after stop")
        .expect("session files remain");
    assert_eq!(after_stop.summary.lifecycle, SessionLifecycleState::Stopped);

    let undo = manager
        .undo_archive_session(&archived.undo_token)
        .await
        .expect("undo archive");
    assert_eq!(
        undo.restored_session.lifecycle,
        SessionLifecycleState::Stopped
    );
    assert_eq!(undo.restored_session.session_key, session_key);
    assert_eq!(undo.sessions.len(), 1);
    assert!(undo.archived_recent.is_empty());
}

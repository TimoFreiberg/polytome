use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use pt_bridge::{
    ArchiveSessionResponse, ArtifactKind, DiffFileStatus, DiffLineKind, VcsDiffSide, VcsDiffSpec,
    SessionLifecycleState, SshHostConfig, VfsNodeKind,
};
use pt_fleet::{
    build_remote_jj_command, get_vcs_diff, vcs_file_lines, resolve_local_jj_workspace,
    resolve_remote_jj_workspace, FleetManager, LocalHostProvider, MockRemoteSession,
    MockSshRunner, SshHostProvider, DEFAULT_POLYTOKEN_BIN, MAX_VCS_FILE_LINES_PER_REQUEST,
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
        config_path: None,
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
    mock.set_vcs_diff(
        "testhost",
        "diff --git a/a.txt b/a.txt\nindex 1111111111..2222222222 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n line1\n-old\n+new\n",
    );
    let document = provider
        .vcs_diff("/remote/project", None, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("remote jj diff");
    assert_eq!(document.spec_label, "working copy (@) · last JJ snapshot");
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
        .vcs_file_lines(
            "/remote/project",
            None,
            &document.snapshot,
            VcsDiffSide::New,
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

    // Remote jj commands must always pass --ignore-working-copy.
    let cmds = mock.recorded_commands();
    let jj_cmds: Vec<&str> = cmds
        .iter()
        .map(|(_, c)| c.as_str())
        .filter(|c| c.contains("jj '--no-pager'"))
        .collect();
    assert!(jj_cmds.len() >= 2, "expected remote jj commands, got {jj_cmds:?}");
    for cmd in jj_cmds {
        assert!(
            cmd.contains("'--ignore-working-copy'"),
            "remote jj command missing --ignore-working-copy: {cmd}"
        );
    }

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
            config_path: None,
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
    document: &'a pt_bridge::VcsDiffDocument,
    path: &str,
) -> &'a pt_bridge::VcsDiffFile {
    document
        .files
        .iter()
        .find(|file| file.path == path)
        .unwrap_or_else(|| panic!("missing diff file {path}"))
}

#[tokio::test]
async fn vcs_diff_real_repository_working_copy_revision_and_range() {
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

    let working = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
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

    let revision = get_vcs_diff(
        &repo,
        &VcsDiffSpec::Revision {
            rev: first_commit.clone(),
        },
        None,
    )
    .await
    .expect("revision diff");
    assert_eq!(revision.spec_label, format!("-r {first_commit}"));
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

    let range = get_vcs_diff(
        &repo,
        &VcsDiffSpec::Range {
            from: first_commit.clone(),
            to: "@".to_string(),
        },
        None,
    )
    .await
    .expect("range diff");
    assert_eq!(range.spec_label, format!("--from {first_commit} --to @"));
    assert_eq!(range.files.len(), 2);
    let range_a = find_file(&range, "a.txt");
    assert_eq!(range_a.status, DiffFileStatus::Modified);
    assert_eq!(range_a.additions, 2);
    assert_eq!(range_a.deletions, 1);
    assert_eq!(
        find_file(&range, "b.txt").status,
        DiffFileStatus::Added
    );

    let filtered = get_vcs_diff(
        &repo,
        &VcsDiffSpec::WorkingCopy,
        Some(&["a.txt".to_string()]),
    )
    .await
    .expect("path filter");
    assert_eq!(filtered.files.len(), 1);
    assert_eq!(filtered.files[0].path, "a.txt");

    for bad_spec in [
        VcsDiffSpec::Revision {
            rev: String::new(),
        },
        VcsDiffSpec::Revision {
            rev: "-r".to_string(),
        },
        VcsDiffSpec::Revision {
            rev: "bad\0rev".to_string(),
        },
        VcsDiffSpec::Range {
            from: "ok".to_string(),
            to: "-bad".to_string(),
        },
    ] {
        let error = get_vcs_diff(&repo, &bad_spec, None)
            .await
            .expect_err("unsafe revision rejected");
        assert!(matches!(error, pt_fleet::FleetError::InvalidArgument(_)));
    }
    let error = get_vcs_diff(
        &repo,
        &VcsDiffSpec::WorkingCopy,
        Some(&["-bad-path".to_string()]),
    )
    .await
    .expect_err("unsafe path rejected");
    assert!(matches!(error, pt_fleet::FleetError::InvalidArgument(_)));
}

#[tokio::test]
async fn vcs_file_lines_real_repository_slicing_clamping_and_validation() {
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

    let doc = get_vcs_diff(&repo,&VcsDiffSpec::WorkingCopy,None).await.unwrap();
    std::fs::write(repo.join("src/long.txt"), "changed after load").unwrap();
    // Happy path: new side working copy slice
    let slice_new = vcs_file_lines(&repo, &doc.snapshot, VcsDiffSide::New, "src/long.txt", 9, 12)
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
    let slice_old = vcs_file_lines(&repo, &doc.snapshot, VcsDiffSide::Old, "src/long.txt", 10, 10)
        .await
        .expect("old slice");
    assert_eq!(slice_old.lines, vec!["base-line-10"]);

    // Clamping at EOF
    let clamped = vcs_file_lines(&repo, &doc.snapshot, VcsDiffSide::New, "src/long.txt", 248, 300)
        .await
        .expect("eof clamp");
    assert_eq!(clamped.start_line, 248);
    assert_eq!(clamped.end_line, 250);
    assert_eq!(clamped.lines, vec!["base-line-248", "base-line-249", "base-line-250"]);
    assert!(!clamped.truncated);
    assert!(!clamped.has_more);

    // Beyond EOF returns empty slice cleanly
    let past_eof = vcs_file_lines(&repo, &doc.snapshot, VcsDiffSide::New, "src/long.txt", 300, 310)
        .await
        .expect("past eof");
    assert!(past_eof.lines.is_empty());
    assert_eq!(past_eof.total_lines, 250);
    assert!(!past_eof.has_more);

    // Per-request line cap (200 lines)
    let capped = vcs_file_lines(&repo, &doc.snapshot, VcsDiffSide::New, "src/long.txt", 1, 250)
        .await
        .expect("capped slice");
    assert_eq!(capped.lines.len() as u32, MAX_VCS_FILE_LINES_PER_REQUEST);
    assert_eq!(capped.end_line, MAX_VCS_FILE_LINES_PER_REQUEST);
    assert!(capped.truncated);
    assert!(capped.has_more);

    // Missing file and invalid revspec return CommandFailed
    let missing = vcs_file_lines(&repo, &doc.snapshot, VcsDiffSide::New, "src/does_not_exist.txt", 1, 5)
        .await
        .expect_err("missing file error");
    assert!(matches!(missing, pt_fleet::FleetError::CommandFailed { .. }));

    let bad_rev = get_vcs_diff(&repo,&VcsDiffSpec::Revision { rev: "nonexistent_rev_xyz".into() },None)
    .await
    .expect_err("bad rev error");
    assert!(matches!(bad_rev, pt_fleet::FleetError::CommandFailed { .. }));

    // Path traversal, absolute path, flag-like path, NUL byte, and invalid ranges rejected
    for bad_path in ["../secret.txt", "src/../secret.txt", "/etc/passwd", "-r", "bad\0path", ""] {
        let err = vcs_file_lines(&repo, &doc.snapshot, VcsDiffSide::New, bad_path, 1, 5)
            .await
            .expect_err("bad path rejected");
        assert!(
            matches!(err, pt_fleet::FleetError::InvalidArgument(_)),
            "expected InvalidArgument for {bad_path:?}, got {err:?}"
        );
    }
    for (s, e) in [(0, 5), (5, 4)] {
        let err = vcs_file_lines(&repo, &doc.snapshot, VcsDiffSide::New, "src/long.txt", s, e)
            .await
            .expect_err("bad range rejected");
        assert!(matches!(err, pt_fleet::FleetError::InvalidArgument(_)));
    }
}

#[tokio::test]
async fn vcs_diff_presets_workspaces_and_invalid_revspec() {
    let temp = TempDir::new("jj-presets-ws");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).expect("src dir");
    std::fs::write(repo.join(".gitignore"), ".workspaces/\n").expect("gitignore");
    std::fs::write(repo.join("src/base.txt"), "line1\nline2\nline3\n").expect("base file");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["describe", "-m", "base"]).await;
    run_jj(&repo, &["bookmark", "create", "main", "-r", "@"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", r#"revset-aliases."trunk()""#, "main"],
    )
    .await;

    // Commit 1 on top of main (parent of working copy)
    run_jj(&repo, &["new", "-m", "parent commit"]).await;
    std::fs::write(repo.join("src/parent_only.txt"), "from parent\n").expect("parent file");
    std::fs::write(repo.join("src/base.txt"), "line1\nline2-parent\nline3\n").expect("edit base");

    // Commit 2 (working copy @)
    run_jj(&repo, &["new", "-m", "working copy"]).await;
    std::fs::write(repo.join("src/wc_only.txt"), "from wc\n").expect("wc file");
    std::fs::write(repo.join("src/base.txt"), "line1\nline2-wc\nline3\n").expect("edit base wc");

    // Preset 2: Parent..@ (@-..@) only includes working-copy changes relative to parent.
    let parent_to_wc = VcsDiffSpec::Range {
        from: "@-".to_string(),
        to: "@".to_string(),
    };
    let parent_diff = get_vcs_diff(&repo, &parent_to_wc, None)
        .await
        .expect("@-..@ diff");
    assert_eq!(parent_diff.spec_label, "--from @- --to @");
    let parent_paths: Vec<&str> = parent_diff.files.iter().map(|f| f.path.as_str()).collect();
    assert!(parent_paths.contains(&"src/wc_only.txt"), "{parent_paths:?}");
    assert!(parent_paths.contains(&"src/base.txt"), "{parent_paths:?}");
    assert!(
        !parent_paths.contains(&"src/parent_only.txt"),
        "parent_only.txt should not appear in @-..@: {parent_paths:?}"
    );

    // Preset 3: Base..@ (trunk()..@) includes both parent commit and working copy.
    let trunk_to_wc = VcsDiffSpec::Range {
        from: "trunk()".to_string(),
        to: "@".to_string(),
    };
    let trunk_diff = get_vcs_diff(&repo, &trunk_to_wc, None)
        .await
        .expect("trunk()..@ diff");
    assert_eq!(trunk_diff.spec_label, "--from trunk() --to @");
    let trunk_paths: Vec<&str> = trunk_diff.files.iter().map(|f| f.path.as_str()).collect();
    assert!(trunk_paths.contains(&"src/parent_only.txt"), "{trunk_paths:?}");
    assert!(trunk_paths.contains(&"src/wc_only.txt"), "{trunk_paths:?}");
    assert!(trunk_paths.contains(&"src/base.txt"), "{trunk_paths:?}");

    // vcs_file_lines on Range resolves old=from and new=to cleanly.
    let trunk_old = vcs_file_lines(&repo, &trunk_diff.snapshot, VcsDiffSide::Old, "src/base.txt", 2, 2)
        .await
        .expect("trunk old line");
    assert_eq!(trunk_old.lines, vec!["line2"]);
    let trunk_new = vcs_file_lines(&repo, &trunk_diff.snapshot, VcsDiffSide::New, "src/base.txt", 2, 2)
        .await
        .expect("trunk new line");
    assert_eq!(trunk_new.lines, vec!["line2-wc"]);

    // Workspace-scoped vcs_diff and vcs_file_lines on .workspaces/a.
    let ws_a = repo.join(".workspaces").join("a");
    std::fs::create_dir_all(repo.join(".workspaces")).expect("workspaces dir");
    run_jj(&repo, &["workspace", "add", "--name", "a", ws_a.to_str().unwrap()]).await;
    std::fs::write(ws_a.join("src/ws_a_only.txt"), "ws-line-1\nws-line-2\n").expect("ws file");

    let resolved_ws =
        resolve_local_jj_workspace(&repo, Some("a")).expect("resolve .workspaces/a");
    let ws_diff = get_vcs_diff(&resolved_ws, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("workspace diff");
    let ws_paths: Vec<&str> = ws_diff.files.iter().map(|f| f.path.as_str()).collect();
    assert!(ws_paths.contains(&"src/ws_a_only.txt"), "{ws_paths:?}");
    assert!(
        !ws_paths.contains(&"src/wc_only.txt"),
        "root wc file should not appear in workspace a: {ws_paths:?}"
    );
    let ws_lines = vcs_file_lines(
        &resolved_ws,
        &ws_diff.snapshot,
        VcsDiffSide::New,
        "src/ws_a_only.txt",
        1,
        2)
    .await
    .expect("workspace file lines");
    assert_eq!(ws_lines.lines, vec!["ws-line-1", "ws-line-2"]);

    // Remote workspace path resolution joins cleanly and rejects unsafe names.
    assert_eq!(
        resolve_remote_jj_workspace("/srv/repo/", Some("a")).expect("remote ws"),
        "/srv/repo/.workspaces/a"
    );
    assert_eq!(
        resolve_remote_jj_workspace("/srv/repo", None).expect("remote root"),
        "/srv/repo"
    );

    // Invalid workspace names and escapes are rejected.
    for bad_ws in ["", ".", "..", "../escape", "a/b", r"a\b", "-flag", "bad\0ws", "missing"] {
        let err = resolve_local_jj_workspace(&repo, Some(bad_ws))
            .expect_err("invalid workspace rejected");
        assert!(
            matches!(err, pt_fleet::FleetError::InvalidArgument(_)),
            "expected InvalidArgument for {bad_ws:?}, got {err:?}"
        );
    }

    // Invalid revspecs return an inspectable JJ CommandFailed error.
    for bad_spec in [
        VcsDiffSpec::Range {
            from: "nonexistent_rev_xyz".to_string(),
            to: "@".to_string(),
        },
        VcsDiffSpec::Revision {
            rev: "bad::rev".to_string(),
        },
    ] {
        let err = get_vcs_diff(&repo, &bad_spec, None)
            .await
            .expect_err("invalid revspec should fail");
        match err {
            pt_fleet::FleetError::CommandFailed { stderr, .. } => {
                assert!(!stderr.is_empty(), "expected JJ stderr for {bad_spec:?}");
            }
            other => panic!("expected CommandFailed for {bad_spec:?}, got {other:?}"),
        }
    }
}

#[tokio::test]
async fn vcs_diff_advanced_trunk_uses_fork_point_and_separates_revset_from_endpoints() {
    let temp = TempDir::new("jj-advanced-trunk");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).expect("src dir");
    std::fs::write(repo.join("src/base.txt"), "line1\nline2\nline3\n").expect("base file");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["describe", "-m", "base"]).await;
    run_jj(&repo, &["bookmark", "create", "main", "-r", "@"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", r#"revset-aliases."trunk()""#, "main"],
    )
    .await;

    // Branch off main: commit 1 (parent of working copy) + commit 2 (working copy).
    run_jj(&repo, &["new", "main", "-m", "branch parent"]).await;
    std::fs::write(repo.join("src/parent_only.txt"), "from parent\n").expect("parent file");
    std::fs::write(repo.join("src/base.txt"), "line1\nline2-parent\nline3\n").expect("edit base");

    run_jj(&repo, &["new", "-m", "branch wc"]).await;
    std::fs::write(repo.join("src/wc_only.txt"), "from wc\n").expect("wc file");
    std::fs::write(repo.join("src/base.txt"), "line1\nline2-wc\nline3\n").expect("edit base wc");
    // Snapshot the branch working copy and record its change ID before advancing trunk.
    let wc_change_id = run_jj(
        &repo,
        &["log", "--no-graph", "-r", "@", "-T", "change_id"],
    )
    .await
    .trim()
    .to_string();

    // Advance trunk (`main`) with a new upstream commit after branch-off.
    run_jj(&repo, &["new", "main", "-m", "upstream advance"]).await;
    std::fs::write(repo.join("src/upstream_only.txt"), "from upstream\n").expect("upstream file");
    run_jj(&repo, &["bookmark", "set", "main", "-r", "@"]).await;

    // Return to the feature branch working copy and add an unsnapshotted edit.
    run_jj(&repo, &["edit", &wc_change_id]).await;
    std::fs::write(repo.join("src/base.txt"), "line1\nline2-wc-live\nline3\n")
        .expect("live edit base wc");

    // 1. Branch preset (`fork_point(trunk() | @)..@`):
    //    shows branch changes including live working-copy edits, and NEVER shows upstream_only.txt as deleted.
    let branch_spec = VcsDiffSpec::Range {
        from: "fork_point(trunk() | @)".to_string(),
        to: "@".to_string(),
    };
    let branch_diff = get_vcs_diff(&repo, &branch_spec, None)
        .await
        .expect("fork_point(trunk() | @)..@ diff");
    assert_eq!(
        branch_diff.spec_label,
        "--from fork_point(trunk() | @) --to @"
    );
    let branch_paths: Vec<&str> = branch_diff.files.iter().map(|f| f.path.as_str()).collect();
    assert!(branch_paths.contains(&"src/parent_only.txt"), "{branch_paths:?}");
    assert!(branch_paths.contains(&"src/wc_only.txt"), "{branch_paths:?}");
    assert!(branch_paths.contains(&"src/base.txt"), "{branch_paths:?}");
    assert!(
        !branch_paths.contains(&"src/upstream_only.txt"),
        "upstream additions after branch-off must not appear as deletions: {branch_paths:?}"
    );
    let base_file = branch_diff
        .files
        .iter()
        .find(|f| f.path == "src/base.txt")
        .expect("src/base.txt in branch diff");
    let base_text: String = base_file
        .hunks
        .iter()
        .flat_map(|h| h.lines.iter().map(|l| l.text.as_str()))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(base_text.contains("line2-wc-live"), "{base_text}");

    let branch_old = vcs_file_lines(
        &repo,
        &branch_diff.snapshot,
        VcsDiffSide::Old,
        "src/base.txt",
        2,
        2)
    .await
    .expect("branch old line");
    assert_eq!(branch_old.lines, vec!["line2"]);
    let branch_new = vcs_file_lines(
        &repo,
        &branch_diff.snapshot,
        VcsDiffSide::New,
        "src/base.txt",
        2,
        2)
    .await
    .expect("branch new line");
    assert_eq!(branch_new.lines, vec!["line2-wc-live"]);

    // 2. Revset (`jj diff -r trunk()..@`):
    //    also excludes upstream_only.txt and supports vcs_file_lines via heads/parents(roots(...)).
    let revset_spec = VcsDiffSpec::Revision {
        rev: "trunk()..@".to_string(),
    };
    let revset_diff = get_vcs_diff(&repo, &revset_spec, None)
        .await
        .expect("-r trunk()..@ diff");
    assert_eq!(revset_diff.spec_label, "-r trunk()..@ · last JJ snapshot");
    assert!(
        revset_diff.snapshot_only,
        "custom revset referencing `@` must be marked snapshot_only"
    );
    let revset_paths: Vec<&str> = revset_diff.files.iter().map(|f| f.path.as_str()).collect();
    assert!(revset_paths.contains(&"src/parent_only.txt"), "{revset_paths:?}");
    assert!(revset_paths.contains(&"src/wc_only.txt"), "{revset_paths:?}");
    assert!(
        !revset_paths.contains(&"src/upstream_only.txt"),
        "revset trunk()..@ must not show upstream additions as deletions: {revset_paths:?}"
    );
    let revset_old = vcs_file_lines(
        &repo,
        &revset_diff.snapshot,
        VcsDiffSide::Old,
        "src/base.txt",
        2,
        2)
    .await
    .expect("revset old line");
    assert_eq!(revset_old.lines, vec!["line2"]);
    let revset_new = vcs_file_lines(
        &repo,
        &revset_diff.snapshot,
        VcsDiffSide::New,
        "src/base.txt",
        2,
        2)
    .await
    .expect("revset new line");
    assert_eq!(revset_new.lines, vec!["line2-wc"]);

    // 3. Explicit endpoints (`--from trunk() --to @`):
    //    directly compares the two trees, so upstream_only.txt appears as deleted.
    let explicit_endpoints = VcsDiffSpec::Range {
        from: "trunk()".to_string(),
        to: "@".to_string(),
    };
    let endpoint_diff = get_vcs_diff(&repo, &explicit_endpoints, None)
        .await
        .expect("--from trunk() --to @ diff");
    assert_eq!(endpoint_diff.spec_label, "--from trunk() --to @");
    assert!(
        !endpoint_diff.snapshot_only,
        "local live explicit endpoints to `@` should not be snapshot_only"
    );
    let upstream_entry = endpoint_diff
        .files
        .iter()
        .find(|f| f.path == "src/upstream_only.txt")
        .expect("explicit --from trunk() --to @ should include upstream_only.txt");
    assert_eq!(upstream_entry.status, DiffFileStatus::Deleted);
}

#[tokio::test]
async fn vcs_diff_and_file_lines_never_mutate_op_log_on_dirty_repo() {
    let temp = TempDir::new("jj-ro-op-log");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).expect("src dir");
    std::fs::write(repo.join("src/mod.txt"), "alpha\nbeta\ngamma\n").expect("write mod");
    std::fs::write(repo.join("src/del.txt"), "delete me\n").expect("write del");
    std::fs::write(repo.join("src/rename_src.txt"), "line1\nline2\nline3\n").expect("write rename");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["commit", "-m", "base"]).await;

    // Make unsnapshotted dirty edits on disk AFTER the last jj command.
    std::fs::write(repo.join("src/mod.txt"), "alpha\nbeta-dirty\ngamma\n").expect("edit mod");
    std::fs::write(repo.join("src/added.txt"), "brand new\n").expect("write added");
    std::fs::remove_file(repo.join("src/del.txt")).expect("remove del");
    std::fs::rename(repo.join("src/rename_src.txt"), repo.join("src/rename_dst.txt"))
        .expect("rename");

    let op_log = |repo: &Path| {
        let out = std::process::Command::new("jj")
            .args([
                "--no-pager",
                "--ignore-working-copy",
                "-R",
                repo.to_str().unwrap(),
                "op",
                "log",
                "-T",
                "id ++ \"\\n\"",
            ])
            .output()
            .expect("jj op log");
        assert!(out.status.success(), "op log failed: {:?}", out.stderr);
        String::from_utf8_lossy(&out.stdout).into_owned()
    };

    let op_before = op_log(&repo);

    // 1. WorkingCopy diff sees all unsnapshotted dirty edits.
    let wc_diff = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("working copy diff");
    let wc_paths: Vec<&str> = wc_diff.files.iter().map(|f| f.path.as_str()).collect();
    assert!(wc_paths.contains(&"src/mod.txt"), "{wc_paths:?}");
    assert!(wc_paths.contains(&"src/added.txt"), "{wc_paths:?}");
    assert!(wc_paths.contains(&"src/del.txt"), "{wc_paths:?}");
    assert!(wc_paths.contains(&"src/rename_dst.txt"), "{wc_paths:?}");

    // 2. Range @-..@ also sees all unsnapshotted dirty edits.
    let range_spec = VcsDiffSpec::Range {
        from: "@-".to_string(),
        to: "@".to_string(),
    };
    let range_diff = get_vcs_diff(&repo, &range_spec, None)
        .await
        .expect("@-..@ diff");
    let range_paths: Vec<&str> = range_diff.files.iter().map(|f| f.path.as_str()).collect();
    assert!(range_paths.contains(&"src/mod.txt"), "{range_paths:?}");
    assert!(range_paths.contains(&"src/added.txt"), "{range_paths:?}");

    // 3. vcs_file_lines returns both dirty new-side content and parent old-side content.
    let new_lines = vcs_file_lines(&repo, &wc_diff.snapshot, VcsDiffSide::New, "src/mod.txt", 1, 3)
        .await
        .expect("new lines");
    assert_eq!(new_lines.lines, vec!["alpha", "beta-dirty", "gamma"]);
    let old_lines = vcs_file_lines(&repo, &wc_diff.snapshot, VcsDiffSide::Old, "src/mod.txt", 1, 3)
        .await
        .expect("old lines");
    assert_eq!(old_lines.lines, vec!["alpha", "beta", "gamma"]);

    let op_after = op_log(&repo);
    assert_eq!(
        op_before, op_after,
        "jj op log must be 100% unchanged after read-only diff and file_lines queries"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn vcs_diff_never_runs_git_hooks_on_temp_index() {
    use std::os::unix::fs::PermissionsExt;

    let temp = TempDir::new("jj-ro-no-hooks");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).expect("src dir");
    std::fs::write(repo.join("src/file.txt"), "before\n").expect("write file");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["commit", "-m", "base"]).await;

    // Install an executable post-index-change hook that writes a marker file inside .git.
    let hooks_dir = repo.join(".git/hooks");
    std::fs::create_dir_all(&hooks_dir).expect("hooks dir");
    let marker = repo.join(".git/post-index-change-ran");
    let hook_path = hooks_dir.join("post-index-change");
    std::fs::write(
        &hook_path,
        format!("#!/bin/sh\necho ran > '{}'\n", marker.display()),
    )
    .expect("write hook");
    std::fs::set_permissions(&hook_path, std::fs::Permissions::from_mode(0o755))
        .expect("chmod hook");

    // Make unsnapshotted edits on disk so temporary git index commands run.
    std::fs::write(repo.join("src/file.txt"), "after\n").expect("edit file");
    std::fs::write(repo.join("src/new.txt"), "added\n").expect("add file");

    let wc_diff = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("working copy diff");
    assert_eq!(wc_diff.files.len(), 2);

    let rev_diff = get_vcs_diff(
        &repo,
        &VcsDiffSpec::Range {
            from: "@".to_string(),
            to: "@-".to_string(),
        },
        None,
    )
    .await
    .expect("reversed diff");
    assert_eq!(rev_diff.files.len(), 2);

    assert!(
        !marker.exists(),
        "temporary git invocations must never trigger .git/hooks/post-index-change"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn vcs_diff_working_copy_ignores_repo_git_filters_and_attributes_both_directions() {
    let temp = TempDir::new("jj-ro-no-filters");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).expect("src dir");
    std::fs::write(repo.join("src/file.txt"), "before\n").expect("write file");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["commit", "-m", "base"]).await;

    // Configure an adversarial clean/smudge/diff filter in .git/config + .gitattributes.
    // Because `required = true` and the filter exits non-zero after writing a marker file,
    // any invocation that reads repo .git/config or applies .gitattributes filters will both
    // create the marker file AND fail.
    let marker = repo.join(".git/evil-filter-ran");
    let git_config_path = repo.join(".git/config");
    let mut git_config = std::fs::read_to_string(&git_config_path).expect("read .git/config");
    git_config.push_str(&format!(
        "\n[filter \"evil\"]\n\tclean = sh -c 'echo ran > \"{}\" && exit 99'\n\tsmudge = sh -c 'echo ran > \"{}\" && exit 99'\n\trequired = true\n[diff \"evil\"]\n\tcommand = sh -c 'echo ran > \"{}\" && exit 99'\n",
        marker.display(),
        marker.display(),
        marker.display(),
    ));
    std::fs::write(&git_config_path, git_config).expect("write evil .git/config");
    std::fs::write(repo.join(".gitattributes"), "* filter=evil diff=evil\n")
        .expect("write .gitattributes");

    // Make unsnapshotted edits on disk AFTER the last jj command.
    std::fs::write(repo.join("src/file.txt"), "after-unsnapshotted\n").expect("edit file");
    std::fs::write(repo.join("src/new.txt"), "brand-new-unsnapshotted\n").expect("add file");

    let fwd = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("forward working copy diff must ignore repo filters");
    let rev = get_vcs_diff(
        &repo,
        &VcsDiffSpec::Range {
            from: "@".to_string(),
            to: "@-".to_string(),
        },
        None,
    )
    .await
    .expect("reversed working copy diff must ignore repo filters");

    assert!(
        !marker.exists(),
        "isolated temp git dir must never execute repo .git/config clean/smudge/diff filters"
    );

    let fwd_file = find_file(&fwd, "src/file.txt");
    assert_eq!(fwd_file.status, DiffFileStatus::Modified);
    assert!(fwd_file.hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Add && l.text == "after-unsnapshotted"));

    let fwd_new = find_file(&fwd, "src/new.txt");
    assert_eq!(fwd_new.status, DiffFileStatus::Added);
    assert!(fwd_new.hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Add && l.text == "brand-new-unsnapshotted"));

    let rev_file = find_file(&rev, "src/file.txt");
    assert_eq!(rev_file.status, DiffFileStatus::Modified);
    assert!(rev_file.hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Del && l.text == "after-unsnapshotted"));
    assert!(rev_file.hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Add && l.text == "before"));

    let rev_new = find_file(&rev, "src/new.txt");
    assert_eq!(rev_new.status, DiffFileStatus::Deleted);
    assert!(rev_new.hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Del && l.text == "brand-new-unsnapshotted"));
}

#[tokio::test]
async fn vcs_diff_self_and_reversed_working_copy_ranges_are_consistent_and_readonly() {
    let temp = TempDir::new("jj-ro-wc-endpoints");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).expect("src dir");
    std::fs::write(repo.join("src/mod.txt"), "alpha\nbeta\ngamma\n").expect("write mod");
    std::fs::write(repo.join("src/del.txt"), "delete me\n").expect("write del");
    std::fs::write(repo.join("src/rename_src.txt"), "line1\nline2\nline3\n").expect("write rename");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["commit", "-m", "base"]).await;

    // Make unsnapshotted edits on disk AFTER the last jj command.
    std::fs::write(repo.join("src/mod.txt"), "alpha\nbeta-dirty\ngamma\n").expect("edit mod");
    std::fs::write(repo.join("src/added.txt"), "brand new\n").expect("write added");
    std::fs::remove_file(repo.join("src/del.txt")).expect("remove del");
    std::fs::rename(
        repo.join("src/rename_src.txt"),
        repo.join("src/rename_dst.txt"),
    )
    .expect("rename");

    let op_log = |repo: &Path| {
        let out = std::process::Command::new("jj")
            .args([
                "--no-pager",
                "--ignore-working-copy",
                "-R",
                repo.to_str().unwrap(),
                "op",
                "log",
                "-T",
                "id ++ \"\\n\"",
            ])
            .output()
            .expect("jj op log");
        assert!(out.status.success(), "op log failed: {:?}", out.stderr);
        String::from_utf8_lossy(&out.stdout).into_owned()
    };

    let op_before = op_log(&repo);

    // 1. `@..@` must return 0 changed files even with unsnapshotted working-copy edits.
    let self_diff = get_vcs_diff(
        &repo,
        &VcsDiffSpec::Range {
            from: "@".to_string(),
            to: "@".to_string(),
        },
        None,
    )
    .await
    .expect("@..@ diff");
    assert_eq!(self_diff.spec_label, "--from @ --to @");
    assert!(
        self_diff.files.is_empty(),
        "expected 0 changed files for @..@, got {:?}",
        self_diff.files
    );

    // 2. `@..@-` must be the exact reverse of `@-..@`, including unsnapshotted edits.
    let fwd = get_vcs_diff(
        &repo,
        &VcsDiffSpec::Range {
            from: "@-".to_string(),
            to: "@".to_string(),
        },
        None,
    )
    .await
    .expect("@-..@ diff");
    let rev = get_vcs_diff(
        &repo,
        &VcsDiffSpec::Range {
            from: "@".to_string(),
            to: "@-".to_string(),
        },
        None,
    )
    .await
    .expect("@..@- diff");

    assert_eq!(fwd.files.len(), 4);
    assert_eq!(rev.files.len(), 4);

    let fwd_mod = find_file(&fwd, "src/mod.txt");
    let rev_mod = find_file(&rev, "src/mod.txt");
    assert_eq!(fwd_mod.status, DiffFileStatus::Modified);
    assert_eq!(rev_mod.status, DiffFileStatus::Modified);
    assert_eq!(fwd_mod.additions, 1);
    assert_eq!(fwd_mod.deletions, 1);
    assert_eq!(rev_mod.additions, 1);
    assert_eq!(rev_mod.deletions, 1);
    assert!(fwd_mod.hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Add && l.text == "beta-dirty"));
    assert!(rev_mod.hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Del && l.text == "beta-dirty"));
    assert!(rev_mod.hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Add && l.text == "beta"));

    let fwd_add = find_file(&fwd, "src/added.txt");
    let rev_add = find_file(&rev, "src/added.txt");
    assert_eq!(fwd_add.status, DiffFileStatus::Added);
    assert_eq!(rev_add.status, DiffFileStatus::Deleted);
    assert_eq!(fwd_add.additions, 1);
    assert_eq!(rev_add.deletions, 1);

    let fwd_del = find_file(&fwd, "src/del.txt");
    let rev_del = find_file(&rev, "src/del.txt");
    assert_eq!(fwd_del.status, DiffFileStatus::Deleted);
    assert_eq!(rev_del.status, DiffFileStatus::Added);
    assert_eq!(fwd_del.deletions, 1);
    assert_eq!(rev_del.additions, 1);

    let fwd_ren = find_file(&fwd, "src/rename_dst.txt");
    let rev_ren = find_file(&rev, "src/rename_src.txt");
    assert_eq!(fwd_ren.status, DiffFileStatus::Renamed);
    assert_eq!(fwd_ren.old_path.as_deref(), Some("src/rename_src.txt"));
    assert_eq!(rev_ren.status, DiffFileStatus::Renamed);
    assert_eq!(rev_ren.old_path.as_deref(), Some("src/rename_dst.txt"));

    let op_after = op_log(&repo);
    assert_eq!(
        op_before, op_after,
        "jj op log must remain unchanged after @..@ and @..@- queries"
    );
}

#[tokio::test]
async fn vcs_diff_working_copy_does_not_leak_ignored_file_removed_since_base_both_directions() {
    let temp = TempDir::new("jj-ro-ignored-removed-secret");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(&repo).expect("repo dir");
    std::fs::write(repo.join("app.txt"), "v1\n").expect("write app.txt");
    std::fs::write(repo.join("private.env"), "API_KEY=placeholder\n")
        .expect("write placeholder private.env");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    // Commit @--: tracks `private.env` with a placeholder value.
    run_jj(&repo, &["commit", "-m", "track placeholder private.env"]).await;

    // Commit @-: removes `private.env` from the repository.
    std::fs::remove_file(repo.join("private.env")).expect("remove tracked private.env");
    std::fs::write(repo.join("app.txt"), "v2\n").expect("update app.txt");
    run_jj(&repo, &["commit", "-m", "remove private.env"]).await;

    // Ignore `private.env` via `.git/info/exclude`, recreate it locally with a secret value,
    // and make an unsnapshotted edit to `app.txt` on disk.
    let exclude_path = repo.join(".git/info/exclude");
    std::fs::create_dir_all(exclude_path.parent().expect("exclude parent")).expect("info dir");
    std::fs::write(&exclude_path, "private.env\n").expect("write .git/info/exclude");
    let secret = "SUPER_SECRET_TOKEN_987654";
    std::fs::write(repo.join("private.env"), format!("API_KEY={secret}\n"))
        .expect("write local secret private.env");
    std::fs::write(repo.join("app.txt"), "v3-live\n").expect("live edit app.txt");

    let assert_no_secret = |doc: &pt_bridge::VcsDiffDocument, label: &str| {
        for file in &doc.files {
            for hunk in &file.hunks {
                for line in &hunk.lines {
                    assert!(
                        !line.text.contains(secret),
                        "{label} leaked ignored secret in {}: {:?}",
                        file.path,
                        line.text
                    );
                }
            }
        }
    };

    // Forward: `@--..@`
    let fwd = get_vcs_diff(
        &repo,
        &VcsDiffSpec::Range {
            from: "@--".to_string(),
            to: "@".to_string(),
        },
        None,
    )
    .await
    .expect("@--..@ diff");
    assert_no_secret(&fwd, "@--..@");

    let fwd_env = find_file(&fwd, "private.env");
    assert_eq!(
        fwd_env.status,
        DiffFileStatus::Deleted,
        "private.env should be deleted in @--..@, not modified with ignored local secret"
    );
    assert!(fwd_env.hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Del && l.text == "API_KEY=placeholder"));
    let fwd_app = find_file(&fwd, "app.txt");
    assert!(fwd_app.hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Add && l.text == "v3-live"));

    // Reverse: `@..@--`
    let rev = get_vcs_diff(
        &repo,
        &VcsDiffSpec::Range {
            from: "@".to_string(),
            to: "@--".to_string(),
        },
        None,
    )
    .await
    .expect("@..@-- diff");
    assert_no_secret(&rev, "@..@--");

    let rev_env = find_file(&rev, "private.env");
    assert_eq!(
        rev_env.status,
        DiffFileStatus::Added,
        "private.env should be added (restoring placeholder) in @..@--, not diffed against ignored local secret"
    );
    assert!(rev_env.hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Add && l.text == "API_KEY=placeholder"));
    let rev_app = find_file(&rev, "app.txt");
    assert!(rev_app.hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Del && l.text == "v3-live"));
}

#[tokio::test]
async fn vcs_diff_working_copy_preserves_core_excludes_file_both_directions() {
    let temp = TempDir::new("jj-ro-core-excludes-file");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(&repo).expect("repo dir");
    std::fs::write(repo.join("app.txt"), "v1\n").expect("write app.txt");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["commit", "-m", "initial commit"]).await;

    let custom_excludes = temp.path().join("custom.gitignore");
    std::fs::write(&custom_excludes, "private.env\n").expect("write custom excludes file");
    let git_cfg = std::process::Command::new("git")
        .args([
            "-C",
            repo.to_str().unwrap(),
            "config",
            "core.excludesFile",
            custom_excludes.to_str().unwrap(),
        ])
        .output()
        .expect("git config core.excludesFile");
    assert!(
        git_cfg.status.success(),
        "git config core.excludesFile failed: {:?}",
        git_cfg.stderr
    );

    std::fs::write(repo.join("private.env"), "SECRET=top-secret-value\n")
        .expect("write ignored private.env");
    std::fs::write(repo.join("app.txt"), "v2-live\n").expect("edit app.txt");

    // Forward: WorkingCopy (`@-..@`)
    let fwd = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("WorkingCopy diff");
    assert!(
        !fwd.files.iter().any(|f| f.path == "private.env"),
        "private.env ignored via core.excludesFile must not appear in WorkingCopy diff: {:?}",
        fwd.files
    );
    let fwd_app = find_file(&fwd, "app.txt");
    assert!(fwd_app.hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Add && l.text == "v2-live"));

    // Reverse: `@..@-`
    let rev = get_vcs_diff(
        &repo,
        &VcsDiffSpec::Range {
            from: "@".to_string(),
            to: "@-".to_string(),
        },
        None,
    )
    .await
    .expect("@..@- diff");
    assert!(
        !rev.files.iter().any(|f| f.path == "private.env"),
        "private.env ignored via core.excludesFile must not appear in @..@- diff: {:?}",
        rev.files
    );
    let rev_app = find_file(&rev, "app.txt");
    assert!(rev_app.hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Del && l.text == "v2-live"));
}

#[tokio::test]
async fn vcs_diff_and_file_lines_handle_unicode_filenames() {
    let temp = TempDir::new("jj-ro-unicode-filename");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(&repo).expect("repo dir");
    let unicode_name = "日本語.txt";
    std::fs::write(repo.join(unicode_name), "line1\nline2\n").expect("write unicode file");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["commit", "-m", "initial unicode file"]).await;

    // Make an unsnapshotted edit to the Unicode file on disk.
    std::fs::write(repo.join(unicode_name), "line1\nline2-edited\nline3\n")
        .expect("edit unicode file");

    let doc = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("WorkingCopy unicode diff");
    let file = find_file(&doc, unicode_name);
    assert_eq!(file.path, unicode_name);
    assert_eq!(file.status, DiffFileStatus::Modified);
    assert!(file.hunks[0]
        .lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Add && l.text == "line2-edited"));

    let new_lines = vcs_file_lines(
        &repo,
        &doc.snapshot,
        VcsDiffSide::New,
        unicode_name,
        1,
        10)
    .await
    .expect("vcs_file_lines New for unicode path");
    assert_eq!(new_lines.path, unicode_name);
    assert_eq!(new_lines.lines, vec!["line1", "line2-edited", "line3"]);

    let old_lines = vcs_file_lines(
        &repo,
        &doc.snapshot,
        VcsDiffSide::Old,
        unicode_name,
        1,
        10)
    .await
    .expect("vcs_file_lines Old for unicode path");
    assert_eq!(old_lines.path, unicode_name);
    assert_eq!(old_lines.lines, vec!["line1", "line2"]);
}

#[cfg(unix)]
#[tokio::test]
async fn jj_workspace_symlink_containment_local_and_remote() {
    use std::os::unix::fs::symlink;

    let temp = TempDir::new("jj-ws-symlink");
    let external = temp.path().join("external");
    let external_ws = external.join("a");
    std::fs::create_dir_all(&external_ws).expect("external ws dir");

    // Case 1: repo/.workspaces is itself a symlink pointing outside repo_root.
    let repo_symlink_root = temp.path().join("repo-symlink-root");
    std::fs::create_dir_all(&repo_symlink_root).expect("repo1");
    symlink(&external, repo_symlink_root.join(".workspaces")).expect("symlink .workspaces");

    let err = resolve_local_jj_workspace(&repo_symlink_root, Some("a"))
        .expect_err("symlinked .workspaces escaping repo root must be rejected");
    assert!(
        matches!(err, pt_fleet::FleetError::InvalidArgument(_)),
        "expected InvalidArgument, got {err:?}"
    );

    let remote_cmd = build_remote_jj_command(
        repo_symlink_root.to_str().unwrap(),
        Some("a"),
        &["status".to_string()],
    )
    .expect("build remote cmd");
    let sh_out = std::process::Command::new("sh")
        .args(["-c", &remote_cmd])
        .output()
        .expect("run remote guard");
    assert!(
        !sh_out.status.success(),
        "remote guard must reject symlinked .workspaces escaping repo root"
    );
    let stderr = String::from_utf8_lossy(&sh_out.stderr);
    assert!(
        stderr.contains("escapes repository root"),
        "expected escape error in stderr, got: {stderr}"
    );

    // Case 2: repo/.workspaces/escape is a symlink pointing outside .workspaces.
    let repo_symlink_child = temp.path().join("repo-symlink-child");
    std::fs::create_dir_all(repo_symlink_child.join(".workspaces")).expect("repo2 .workspaces");
    symlink(&external_ws, repo_symlink_child.join(".workspaces").join("escape"))
        .expect("symlink child");

    let err_child = resolve_local_jj_workspace(&repo_symlink_child, Some("escape"))
        .expect_err("symlinked child workspace escaping .workspaces must be rejected");
    assert!(
        matches!(err_child, pt_fleet::FleetError::InvalidArgument(_)),
        "expected InvalidArgument, got {err_child:?}"
    );

    let remote_child_cmd = build_remote_jj_command(
        repo_symlink_child.to_str().unwrap(),
        Some("escape"),
        &["status".to_string()],
    )
    .expect("build remote child cmd");
    let sh_child_out = std::process::Command::new("sh")
        .args(["-c", &remote_child_cmd])
        .output()
        .expect("run remote child guard");
    assert!(
        !sh_child_out.status.success(),
        "remote guard must reject symlinked child escaping .workspaces"
    );
    let stderr_child = String::from_utf8_lossy(&sh_child_out.stderr);
    assert!(
        stderr_child.contains("escapes repository .workspaces directory"),
        "expected child escape error in stderr, got: {stderr_child}"
    );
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

    let host_mise_data_dir = std::env::var_os("MISE_DATA_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("XDG_DATA_HOME")
                .filter(|v| !v.is_empty())
                .map(|v| PathBuf::from(v).join("mise"))
        })
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share/mise")));
    let mut command = tokio::process::Command::new(pt_fleet::resolve_executable(
        Path::new(DEFAULT_POLYTOKEN_BIN),
        "polytoken",
    ));
    if let Some(mise_dir) = host_mise_data_dir {
        command.env("MISE_DATA_DIR", mise_dir);
    }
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
        if let Ok(sessions) = provider.discover_sessions().await {
            if let Some(discovered) = sessions
                .into_iter()
                .find(|s| s.summary.lifecycle == SessionLifecycleState::Live)
            {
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

    let session_id = discovered.summary.session_id.clone();
    assert!(!session_id.is_empty());
    assert_eq!(discovered.summary.host_id, "local");
    assert_eq!(discovered.summary.session_key, format!("local:{session_id}"));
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
        .discover_session_by_id(&session_id)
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

#[tokio::test]
async fn vcs_diff_preserves_git_info_exclude_both_directions() {
    let temp = TempDir::new("jj-ro-info-exclude");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).expect("src dir");
    std::fs::write(repo.join("src/tracked.txt"), "before\n").expect("write tracked");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["commit", "-m", "base"]).await;

    // Exclude `private.env` via `.git/info/exclude` (local per-repo exclude file).
    let exclude_path = repo.join(".git/info/exclude");
    std::fs::create_dir_all(exclude_path.parent().unwrap()).expect("info dir");
    let mut exclude_content = std::fs::read_to_string(&exclude_path).unwrap_or_default();
    if !exclude_content.ends_with('\n') && !exclude_content.is_empty() {
        exclude_content.push('\n');
    }
    exclude_content.push_str("private.env\n");
    std::fs::write(&exclude_path, exclude_content).expect("write info/exclude");

    // Create `private.env` and modify a tracked file on disk without snapshotting.
    std::fs::write(repo.join("private.env"), "SECRET_TOKEN=super-secret\n")
        .expect("write private.env");
    std::fs::write(repo.join("src/tracked.txt"), "after\n").expect("edit tracked");

    // Forward working-copy diff must include tracked change and omit private.env.
    let fwd = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("forward diff");
    assert!(!fwd.snapshot_only);
    let fwd_paths: Vec<&str> = fwd.files.iter().map(|f| f.path.as_str()).collect();
    assert!(fwd_paths.contains(&"src/tracked.txt"), "{fwd_paths:?}");
    assert!(
        !fwd_paths.contains(&"private.env"),
        "private.env must be excluded in forward diff: {fwd_paths:?}"
    );

    // Reversed working-copy diff (@..@-) must also omit private.env.
    let rev = get_vcs_diff(
        &repo,
        &VcsDiffSpec::Range {
            from: "@".to_string(),
            to: "@-".to_string(),
        },
        None,
    )
    .await
    .expect("reversed diff");
    assert!(!rev.snapshot_only);
    let rev_paths: Vec<&str> = rev.files.iter().map(|f| f.path.as_str()).collect();
    assert!(rev_paths.contains(&"src/tracked.txt"), "{rev_paths:?}");
    assert!(
        !rev_paths.contains(&"private.env"),
        "private.env must be excluded in reversed diff: {rev_paths:?}"
    );
}

#[tokio::test]
async fn vcs_diff_merge_fallback_sets_snapshot_only_and_binds_vcs_file_lines() {
    let temp = TempDir::new("jj-ro-merge-snapshot");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).expect("src dir");

    let base_lines: String = (1..=25).map(|i| format!("base-line-{i}\n")).collect();
    std::fs::write(repo.join("src/merge.txt"), &base_lines).expect("write base");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["describe", "-m", "base"]).await;
    run_jj(&repo, &["bookmark", "create", "base", "-r", "@"]).await;

    // Create two divergent branches off base.
    run_jj(&repo, &["new", "base", "-m", "branch-a"]).await;
    std::fs::write(repo.join("src/a.txt"), "branch a\n").expect("write a");
    run_jj(&repo, &["bookmark", "create", "branch-a", "-r", "@"]).await;

    run_jj(&repo, &["new", "base", "-m", "branch-b"]).await;
    std::fs::write(repo.join("src/b.txt"), "branch b\n").expect("write b");
    run_jj(&repo, &["bookmark", "create", "branch-b", "-r", "@"]).await;

    // Create a 2-parent merge commit as @ and snapshot a change on line 1 (keeping line 15 as snapshotted).
    run_jj(&repo, &["new", "branch-a", "branch-b", "-m", "merge"]).await;
    let snapshotted_lines: String = (1..=25)
        .map(|i| match i {
            1 => "snapshotted-line-1\n".to_string(),
            15 => "snapshotted-line-15\n".to_string(),
            _ => format!("base-line-{i}\n"),
        })
        .collect();
    std::fs::write(repo.join("src/merge.txt"), &snapshotted_lines).expect("write snapshotted");
    // Snapshot @ via `jj status`.
    run_jj(&repo, &["status"]).await;

    // Make an unsnapshotted live-only edit on line 15 AFTER the snapshot.
    let live_lines: String = (1..=25)
        .map(|i| match i {
            1 => "snapshotted-line-1\n".to_string(),
            15 => "live-only-unsnapshotted-line-15\n".to_string(),
            _ => format!("base-line-{i}\n"),
        })
        .collect();
    std::fs::write(repo.join("src/merge.txt"), &live_lines).expect("write live edit");

    // 2-parent merge `@-` resolves to 2 commits -> falls back to `last JJ snapshot`.
    let doc = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("merge working copy diff");
    assert!(
        doc.snapshot_only,
        "2-parent merge fallback must set snapshot_only=true"
    );
    assert!(
        doc.spec_label.contains("last JJ snapshot"),
        "expected 'last JJ snapshot' in spec_label, got {:?}",
        doc.spec_label
    );

    assert!(doc.snapshot.resolved_from_commit.is_none());
    assert!(doc.snapshot.operation_id.is_some());
    run_jj(&repo,&["status"]).await;
    // The pinned operation still refers to the previous merge snapshot.
    let snap_line_15 = vcs_file_lines(
        &repo,
        &doc.snapshot,
        VcsDiffSide::New,
        "src/merge.txt",
        15,
        15)
    .await
    .expect("snapshot_only file lines");
    assert_eq!(snap_line_15.lines, vec!["snapshotted-line-15"]);
}

#[tokio::test]
async fn vcs_diff_excludes_nested_jj_workspaces_without_gitignore() {
    let temp = TempDir::new("jj-nested-ws-no-ignore");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).expect("src dir");
    std::fs::write(repo.join("src/base.txt"), "hello\n").expect("write base");

    // Deliberately NO `.gitignore` in the repository.
    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["commit", "-m", "base"]).await;

    // Create nested JJ workspaces at `@-` under both an unignored directory (`nested-ws/bar`)
    // and `.workspaces/bar` (which may or may not be in the operator's global gitignore).
    std::fs::create_dir_all(repo.join("nested-ws")).expect("nested-ws dir");
    std::fs::create_dir_all(repo.join(".workspaces")).expect("workspaces dir");
    run_jj(&repo, &["workspace", "add", "nested-ws/bar", "-r", "@-"]).await;
    run_jj(
        &repo,
        &["workspace", "add", "--name", "bar-ws", ".workspaces/bar", "-r", "@-"],
    )
    .await;

    // Root working-copy diff must match native `jj diff` (0 files, no staged subproject).
    let doc = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("root diff with nested @- workspaces");
    assert!(!doc.snapshot_only);
    assert!(
        doc.files.is_empty(),
        "expected empty diff with nested @- workspaces, got: {:?}",
        doc.files.iter().map(|f| &f.path).collect::<Vec<_>>()
    );

    // Non-workspace sibling files under `nested-ws/` must NOT be excluded.
    std::fs::write(repo.join("nested-ws/notes.txt"), "keep me\n").expect("write notes");
    let with_notes = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("root diff with sibling notes file");
    assert!(!with_notes.snapshot_only);
    let paths: Vec<&str> = with_notes.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, vec!["nested-ws/notes.txt"]);
}

#[tokio::test]
async fn vcs_diff_handles_nested_jj_workspace_at_root_without_gitignore() {
    let temp = TempDir::new("jj-nested-ws-root");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).expect("src dir");
    std::fs::write(repo.join("src/base.txt"), "line1\nline2\n").expect("write base");

    // Deliberately NO `.gitignore` in the repository.
    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["commit", "-m", "base"]).await;

    // Create nested JJ workspaces at virtual `root()` (no checked-out commit) under both an
    // unignored directory (`nested-ws/empty`) and `.workspaces/empty`.
    std::fs::create_dir_all(repo.join("nested-ws")).expect("nested-ws dir");
    std::fs::create_dir_all(repo.join(".workspaces")).expect("workspaces dir");
    run_jj(
        &repo,
        &["workspace", "add", "nested-ws/empty", "-r", "root()"],
    )
    .await;
    run_jj(
        &repo,
        &[
            "workspace",
            "add",
            "--name",
            "empty-ws",
            ".workspaces/empty",
            "-r",
            "root()",
        ],
    )
    .await;

    // Root working-copy diff must succeed cleanly (no git add exit 128) and return 0 files.
    let clean = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("root diff with nested root() workspaces");
    assert!(!clean.snapshot_only);
    assert!(
        clean.files.is_empty(),
        "expected empty diff with nested root() workspaces, got: {:?}",
        clean.files.iter().map(|f| &f.path).collect::<Vec<_>>()
    );

    // Real edit to a tracked file in root must still be detected cleanly.
    std::fs::write(repo.join("src/base.txt"), "line1\nline2-edited\n").expect("edit base");
    let dirty = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("root diff after editing tracked file");
    assert!(!dirty.snapshot_only);
    let paths: Vec<&str> = dirty.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, vec!["src/base.txt"]);
}

#[tokio::test]
async fn vcs_diff_excludes_unignored_target_nested_jj_workspace_at_root() {
    let temp = TempDir::new("jj-nested-ws-unignored-target");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).expect("src dir");
    std::fs::write(repo.join("src/base.txt"), "hello\n").expect("write base");

    // Deliberately NO `.gitignore` so `target/` is unignored.
    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["commit", "-m", "base"]).await;

    // Create a nested JJ workspace at `root()` under unignored `target/empty`.
    std::fs::create_dir_all(repo.join("target")).expect("target dir");
    run_jj(&repo, &["workspace", "add", "target/empty", "-r", "root()"]).await;

    let clean = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("root diff with unignored target/empty workspace");
    assert!(!clean.snapshot_only);
    assert!(
        clean.files.is_empty(),
        "expected empty diff with unignored target/empty workspace, got: {:?}",
        clean.files.iter().map(|f| &f.path).collect::<Vec<_>>()
    );

    // Ordinary sibling files inside unignored `target/` must still be detected.
    std::fs::write(repo.join("target/notes.txt"), "sibling\n").expect("write target sibling");
    let with_sibling = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("root diff with sibling file under target/");
    assert!(!with_sibling.snapshot_only);
    let paths: Vec<&str> = with_sibling.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, vec!["target/notes.txt"]);
}

#[tokio::test]
async fn vcs_diff_excludes_nested_jj_workspace_at_root_with_gitignore_negation() {
    let temp = TempDir::new("jj-nested-ws-gitignore-negation");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).expect("src dir");
    std::fs::write(repo.join("src/base.txt"), "hello\n").expect("write base");
    // Negated `.gitignore` pattern overrides any `info/exclude` entry for `nested-ws/empty/`.
    std::fs::write(repo.join(".gitignore"), "!nested-ws/empty/\n").expect("write .gitignore");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["commit", "-m", "base"]).await;

    std::fs::create_dir_all(repo.join("nested-ws")).expect("nested-ws dir");
    run_jj(
        &repo,
        &["workspace", "add", "nested-ws/empty", "-r", "root()"],
    )
    .await;

    let clean = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("root diff with negated gitignore nested-ws/empty workspace");
    assert!(!clean.snapshot_only);
    assert!(
        clean.files.is_empty(),
        "expected empty diff with negated gitignore nested-ws/empty workspace, got: {:?}",
        clean.files.iter().map(|f| &f.path).collect::<Vec<_>>()
    );

    // Ordinary sibling file under `nested-ws/` must still be detected.
    std::fs::write(repo.join("nested-ws/notes.txt"), "keep me\n").expect("write sibling notes");
    let with_sibling = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("root diff with sibling notes.txt");
    assert!(!with_sibling.snapshot_only);
    let paths: Vec<&str> = with_sibling.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, vec!["nested-ws/notes.txt"]);
}

#[tokio::test]
async fn vcs_diff_sparse_checkout_falls_back_to_snapshot_only() {
    let temp = TempDir::new("jj-sparse-checkout");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).expect("src dir");
    std::fs::write(repo.join("README.md"), "root readme\n").expect("write README.md");
    let base_lines: String = (1..=25).map(|i| format!("base-line-{i}\n")).collect();
    std::fs::write(repo.join("src/app.txt"), &base_lines).expect("write src/app.txt");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["commit", "-m", "base"]).await;

    // Restrict the sparse working copy to `src/` only (removing `README.md` from disk).
    run_jj(&repo, &["sparse", "set", "--clear", "--add", "src"]).await;
    assert!(
        !repo.join("README.md").exists(),
        "README.md should be absent from sparse checkout on disk"
    );

    // 1. Clean sparse workspace: must return 0 files (NOT false deletion of README.md),
    //    with `snapshot_only == true` and "last JJ snapshot" in `spec_label`.
    let clean = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("clean sparse workspace diff");
    assert!(
        clean.snapshot_only,
        "sparse checkout must fall back to snapshot_only=true"
    );
    assert!(
        clean.spec_label.contains("last JJ snapshot"),
        "expected 'last JJ snapshot' in spec_label, got {:?}",
        clean.spec_label
    );
    assert!(
        clean.files.is_empty(),
        "clean sparse workspace must not report out-of-sparse files as deleted: {:?}",
        clean.files.iter().map(|f| &f.path).collect::<Vec<_>>()
    );

    // 2. Dirty sparse workspace: snapshotted change inside `src/` + unsnapshotted live edit.
    let snapshotted_lines: String = (1..=25)
        .map(|i| match i {
            1 => "snapshotted-line-1\n".to_string(),
            15 => "snapshotted-line-15\n".to_string(),
            _ => format!("base-line-{i}\n"),
        })
        .collect();
    std::fs::write(repo.join("src/app.txt"), &snapshotted_lines).expect("write snapshotted edit");
    run_jj(&repo, &["status"]).await;

    let live_lines: String = (1..=25)
        .map(|i| match i {
            1 => "snapshotted-line-1\n".to_string(),
            15 => "live-only-unsnapshotted-line-15\n".to_string(),
            _ => format!("base-line-{i}\n"),
        })
        .collect();
    std::fs::write(repo.join("src/app.txt"), &live_lines).expect("write unsnapshotted live edit");

    let dirty = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("dirty sparse workspace diff");
    assert!(dirty.snapshot_only);
    assert!(dirty.spec_label.contains("last JJ snapshot"));
    let paths: Vec<&str> = dirty.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, vec!["src/app.txt"]);
    let app_file = find_file(&dirty, "src/app.txt");
    assert!(app_file
        .hunks
        .iter()
        .flat_map(|h| &h.lines)
        .any(|l| l.kind == DiffLineKind::Add && l.text == "snapshotted-line-15"));
    assert!(!app_file
        .hunks
        .iter()
        .flat_map(|h| &h.lines)
        .any(|l| l.text.contains("live-only-unsnapshotted-line-15")));

    // `vcs_file_lines(..., true)` must stay consistent with the JJ snapshot, not live disk.
    let snap_line_15 = vcs_file_lines(
        &repo,
        &dirty.snapshot,
        VcsDiffSide::New,
        "src/app.txt",
        15,
        15)
    .await
    .expect("snapshot_only file lines in sparse workspace");
    assert_eq!(snap_line_15.lines, vec!["snapshotted-line-15"]);
}

#[tokio::test]
async fn vcs_diff_sparse_checkout_leading_space_dot_falls_back_to_snapshot_only() {
    let temp = TempDir::new("jj-sparse-leading-space-dot");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join(" .")).expect("create leading-space dot dir");
    std::fs::write(repo.join("README.md"), "root readme\n").expect("write README.md");
    std::fs::write(repo.join(" ./kept.txt"), "kept\n").expect("write kept.txt");

    run_jj(&repo, &["git", "init", "--colocate"]).await;
    run_jj(&repo, &["config", "set", "--repo", "user.name", "Test"]).await;
    run_jj(
        &repo,
        &["config", "set", "--repo", "user.email", "test@example.com"],
    )
    .await;
    run_jj(&repo, &["commit", "-m", "base"]).await;

    // Restrict the sparse working copy to `" ."` only (removing `README.md` from disk).
    run_jj(&repo, &["sparse", "set", "--clear", "--add", " ."]).await;
    assert!(
        !repo.join("README.md").exists(),
        "README.md should be absent from sparse checkout on disk"
    );

    let doc = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("sparse workspace diff for leading-space dot dir");
    assert!(
        doc.snapshot_only,
        "sparse pattern ` .` must not be trimmed to `.` and must fall back to snapshot_only=true"
    );
    assert!(
        doc.files.is_empty(),
        "clean sparse workspace with pattern ` .` must not report out-of-sparse files as deleted: {:?}",
        doc.files.iter().map(|f| &f.path).collect::<Vec<_>>()
    );
}

fn git_fixture(repo: &Path, args: &[&str]) -> String {
    let output=std::process::Command::new("git")
        .current_dir(repo)
        .env("GIT_CONFIG_GLOBAL","/dev/null")
        .env("GIT_CONFIG_NOSYSTEM","1")
        .args(["-c","user.name=Test","-c","user.email=test@example.com"])
        .args(args).output().unwrap();
    assert!(output.status.success(), "git {args:?}: {}",String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap().trim().into()
}

// Run the real POSIX command the SSH provider would send, without network access.
struct Loopback;
impl pt_fleet::SshRunner for Loopback {
    fn run_command<'a>(&'a self,_:&'a str,command:&'a str)->pt_fleet::BoxFuture<'a,Result<pt_fleet::SshOutput,pt_fleet::FleetError>>{
        Box::pin(async move {
            let out=tokio::process::Command::new("sh").args(["-c",command]).output().await?;
            Ok(pt_fleet::SshOutput{status:out.status.code(),stdout:String::from_utf8_lossy(&out.stdout).into_owned(),stderr:String::from_utf8_lossy(&out.stderr).into_owned()})
        })
    }

    fn open_tunnel<'a>(&'a self,_:&'a str,_:u16)->pt_fleet::BoxFuture<'a,Result<Box<dyn pt_fleet::TunnelStream>,pt_fleet::FleetError>>{
        unreachable!()
    }
}

fn loopback_provider()->SshHostProvider {
    SshHostProvider::new(SshHostConfig{alias:"fixture".into(),polytoken_bin:None,data_path:None,config_path:None},Arc::new(Loopback))
}

#[tokio::test]
async fn git_worktree_live_snapshot_includes_untracked_and_preserves_index(){
    use std::fs::{read,write};
    let temp=TempDir::new("git only");
    let repo=temp.path().join("repo's root");
    let other=temp.path().join("other worktree");
    std::fs::create_dir(&repo).unwrap();
    git_fixture(&repo,&["init","-b","main"]);
    write(repo.join(".gitignore"),"ignored\n").unwrap();
    write(repo.join("with spaces"),"first\nold\n").unwrap();
    git_fixture(&repo,&["add","."]);
    git_fixture(&repo,&["commit","-m","base"]);
    git_fixture(&repo,&["worktree","add","-b","topic",other.to_str().unwrap()]);
    let key=other.canonicalize().unwrap().to_string_lossy().to_string();
    assert!(other.join(".git").is_file());
    let remote=loopback_provider();
    assert_eq!(pt_fleet::list_vcs_workspaces(&repo).await.unwrap(),vec![key.clone()]);
    assert_eq!(remote.list_vcs_workspaces(repo.to_str().unwrap()).await.unwrap(),vec![key.clone()]);
    assert!(pt_fleet::resolve_vcs_workspace(&repo,Some("/tmp")).await.is_err());
    let selected=pt_fleet::resolve_vcs_workspace(&repo,Some(&key)).await.unwrap();
    let index=git_fixture(&other,&["rev-parse","--git-path","index"]);
    write(other.join("with spaces"),"staged\n").unwrap();
    git_fixture(&other,&["add","."]);
    let before=read(&index).unwrap();
    write(other.join("with spaces"),"first\nlive\n").unwrap();
    write(other.join("new file"),"added\n").unwrap();
    write(other.join("ignored"),"never show\n").unwrap();
    let doc=get_vcs_diff(&selected,&VcsDiffSpec::WorkingCopy,None).await.unwrap();
    assert_eq!(doc.files.len(),2);
    assert_eq!(find_file(&doc,"new file").status,DiffFileStatus::Added);
    assert_eq!(find_file(&doc,"with spaces").old_path,None);
    assert!(doc.snapshot.operation_id.is_none());
    let ssh=remote.vcs_diff(repo.to_str().unwrap(),Some(&key),&VcsDiffSpec::WorkingCopy,None).await.unwrap();
    assert_eq!(doc.files,ssh.files);
    write(other.join("with spaces"),"later\n").unwrap();
    let lines=vcs_file_lines(&selected,&doc.snapshot,VcsDiffSide::New,"with spaces",2,2).await.unwrap();
    assert_eq!(lines.lines,["live"]);
    let lines=vcs_file_lines(&selected,&doc.snapshot,VcsDiffSide::Old,"with spaces",2,2).await.unwrap();
    assert_eq!(lines.lines,["old"]);
    assert_eq!(read(index).unwrap(),before);
}

#[tokio::test]
async fn git_commit_branch_and_ranges_distinguish_merge_base_from_endpoints(){
    let temp=TempDir::new("git-branch");
    let repo=temp.path();
    git_fixture(repo,&["init","-b","main"]);
    let add=|name:&str|{
        std::fs::write(repo.join(name),name).unwrap();
        git_fixture(repo,&["add",name]);
        git_fixture(repo,&["commit","-m",name]);
        git_fixture(repo,&["rev-parse","HEAD"])
    };
    let base=add("base");
    git_fixture(repo,&["checkout","-b","topic"]);
    let topic=add("topic");
    git_fixture(repo,&["checkout","main"]);
    add("upstream");
    git_fixture(repo,&["checkout","topic"]);
    std::fs::write(repo.join("dirty"),"dirty").unwrap();
    let revision=|rev:&str|VcsDiffSpec::Revision{rev:rev.into()};
    for spec in [revision("topic"),revision("main...topic"),VcsDiffSpec::Branch] {
        let doc=get_vcs_diff(repo,&spec,None).await.unwrap();
        assert_eq!(doc.snapshot.resolved_from_commit.as_ref(),Some(&base));
        assert_eq!(doc.snapshot.resolved_to_commit.as_ref(),Some(&topic));
        assert_eq!(doc.files.len(),if spec==VcsDiffSpec::Branch {2}else{1});
        assert_eq!(find_file(&doc,"topic").status,DiffFileStatus::Added);
    }
    for spec in [revision("main..topic"),VcsDiffSpec::Range{from:"main".into(),to:"topic".into()}]{
        let doc=get_vcs_diff(repo,&spec,None).await.unwrap();
        assert_eq!(doc.files.len(),2);
        assert_eq!(find_file(&doc,"upstream").status,DiffFileStatus::Deleted);
    }
    let root=get_vcs_diff(repo,&revision(&base),None).await.unwrap();
    assert_eq!(find_file(&root,"base").status,DiffFileStatus::Added);
}

#[tokio::test]
async fn jj_pins_operation_and_lists_workspaces_locally_and_over_ssh(){
    let temp=TempDir::new("jj-pin");
    let repo=temp.path();
    run_jj(repo,&["git","init","--colocate"]).await;
    std::fs::write(repo.join("file name"),"before\n").unwrap();
    run_jj(repo,&["commit","-m","base"]).await;
    std::fs::create_dir(repo.join(".workspaces")).unwrap();
    run_jj(repo,&["workspace","add",".workspaces/second"]).await;
    let ssh=loopback_provider();
    assert_eq!(pt_fleet::list_vcs_workspaces(repo).await.unwrap(),["second"]);
    assert_eq!(ssh.list_vcs_workspaces(repo.to_str().unwrap()).await.unwrap(),["second"]);
    std::fs::write(repo.join("file name"),"pinned\n").unwrap();
    run_jj(repo,&["status"]).await;
    let doc=ssh.vcs_diff(repo.to_str().unwrap(),None,&VcsDiffSpec::WorkingCopy,None).await.unwrap();
    assert!(doc.snapshot.operation_id.is_some());
    std::fs::write(repo.join("file name"),"later\n").unwrap();
    run_jj(repo,&["status"]).await;
    let lines=ssh.vcs_file_lines(repo.to_str().unwrap(),None,&doc.snapshot,VcsDiffSide::New,"file name",1..=1).await.unwrap();
    assert_eq!(lines.lines,["pinned"]);
}

#[test]
fn diff_preview_preserves_metadata_and_recovers_after_each_limit(){
    let raw=format!("diff --git a/a file b/a file\nold mode 100644\nnew mode 100755\ndiff --git a/a file \"b/copied file\"\ncopy from a file\ncopy to copied file\ndiff --git a/big b/big\n@@ -0,0 +1 @@\n+{}\ndiff --git a/many b/many\n@@ -0,0 +1,6000 @@\n{}diff --git a/ok b/ok\n@@ -0,0 +1 @@\n+ok\n","x".repeat(5*1024*1024),"+a\n".repeat(6000));
    let doc=pt_fleet::parse_git_unified_diff("fixture",&raw);
    let mode=find_file(&doc,"a file");
    assert!(mode.mode_changed && mode.hunks.is_empty() && mode.old_path.is_none());
    let copy=find_file(&doc,"copied file");
    assert_eq!(copy.status,DiffFileStatus::Copied);
    assert_eq!(copy.old_path.as_deref(),Some("a file"));
    assert!(find_file(&doc,"big").truncated_reason.as_ref().unwrap().contains("256 KiB"));
    let many=find_file(&doc,"many");
    assert!(many.truncated_reason.as_ref().unwrap().contains("5,000"));
    assert!(many.additions<=5000);
    assert_eq!(find_file(&doc,"ok").additions,1);
}

#[test]
fn diff_preview_enforces_aggregate_4mib_budget_across_many_small_files() {
    let mut raw = String::new();
    let payload = "+".to_string() + &"a".repeat(200) + "\n";
    let hunk_body = payload.repeat(12); // ~2.4 KiB per file, well under 256 KiB and 5,000 lines
    for i in 0..2500 {
        raw.push_str(&format!(
            "diff --git a/file_{i:04}.txt b/file_{i:04}.txt\n\
             new file mode 100644\n\
             --- /dev/null\n\
             +++ b/file_{i:04}.txt\n\
             @@ -0,0 +1,12 @@\n\
             {hunk_body}"
        ));
    }
    assert!(raw.len() > 5 * 1024 * 1024);
    let doc = pt_fleet::parse_git_unified_diff("many-small", &raw);
    let reason = doc
        .truncated_reason
        .as_deref()
        .expect("aggregate 4 MiB truncation must set document truncated_reason");
    assert!(reason.contains("4 MiB"), "unexpected reason: {reason}");
    assert!(
        doc.files.len() > 100 && doc.files.len() < 2500,
        "expected partial file list bounded by 4 MiB, got {} files",
        doc.files.len()
    );
}

#[cfg(unix)]
#[tokio::test]
async fn resolve_vcs_workspace_rejects_symlinked_and_unrelated_worktrees() {
    use std::os::unix::fs::symlink;

    let temp = TempDir::new("worktree-symlink-reject");
    let repo = temp.path().join("repo");
    let other_repo = temp.path().join("other-repo");
    let wt = temp.path().join("wt");
    std::fs::create_dir(&repo).unwrap();
    std::fs::create_dir(&other_repo).unwrap();

    git_fixture(&repo, &["init", "-b", "main"]);
    std::fs::write(repo.join("a.txt"), "origin\n").unwrap();
    git_fixture(&repo, &["add", "."]);
    git_fixture(&repo, &["commit", "-m", "base"]);
    git_fixture(&repo, &["worktree", "add", "-b", "topic", wt.to_str().unwrap()]);
    let wt_key = wt.canonicalize().unwrap().to_string_lossy().to_string();

    git_fixture(&other_repo, &["init", "-b", "main"]);
    std::fs::write(other_repo.join("secret.txt"), "unrelated\n").unwrap();
    git_fixture(&other_repo, &["add", "."]);
    git_fixture(&other_repo, &["commit", "-m", "other"]);

    // Replace registered worktree with a symlink to an unrelated repository.
    std::fs::remove_dir_all(&wt).unwrap();
    symlink(&other_repo, &wt).unwrap();

    let err = pt_fleet::resolve_vcs_workspace(&repo, Some(&wt_key))
        .await
        .expect_err("symlinked worktree must be rejected locally");
    assert!(matches!(err, pt_fleet::FleetError::InvalidArgument(_)), "unexpected error: {err:?}");

    let remote = loopback_provider();
    let remote_err = remote
        .vcs_diff(repo.to_str().unwrap(), Some(&wt_key), &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect_err("symlinked worktree must be rejected over SSH");
    assert!(
        matches!(remote_err, pt_fleet::FleetError::InvalidArgument(_)),
        "unexpected remote error: {remote_err:?}"
    );

    // Replace registered worktree with a real directory hosting an unrelated Git repo.
    std::fs::remove_file(&wt).unwrap();
    std::fs::create_dir(&wt).unwrap();
    git_fixture(&wt, &["init", "-b", "main"]);
    std::fs::write(wt.join("secret.txt"), "unrelated-dir\n").unwrap();
    git_fixture(&wt, &["add", "."]);
    git_fixture(&wt, &["commit", "-m", "unrelated"]);

    let unrelated_err = pt_fleet::resolve_vcs_workspace(&repo, Some(&wt_key))
        .await
        .expect_err("unrelated repo at registered worktree path must be rejected");
    assert!(
        matches!(unrelated_err, pt_fleet::FleetError::InvalidArgument(_)),
        "unexpected error: {unrelated_err:?}"
    );
}

#[tokio::test]
async fn remote_git_live_snapshot_excludes_jj_and_nested_workspaces_with_gitignore_negation() {
    let temp = TempDir::new("remote-git-nested-jj");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).unwrap();
    std::fs::write(repo.join("src/base.txt"), "hello\n").unwrap();
    std::fs::write(repo.join(".gitignore"), "!nested-ws/empty/\n").unwrap();

    git_fixture(&repo, &["init", "-b", "main"]);
    git_fixture(&repo, &["add", "."]);
    git_fixture(&repo, &["commit", "-m", "base"]);

    // Create a nested jj workspace directory and an ordinary sibling file.
    std::fs::create_dir_all(repo.join("nested-ws/empty/.jj/repo")).unwrap();
    std::fs::write(repo.join("nested-ws/empty/.jj/repo/store"), "meta\n").unwrap();
    std::fs::write(repo.join("nested-ws/empty/nested.txt"), "should not appear\n").unwrap();
    std::fs::write(repo.join("nested-ws/notes.txt"), "keep me\n").unwrap();

    let remote = loopback_provider();
    let doc = remote
        .vcs_diff(repo.to_str().unwrap(), None, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("remote git live diff");
    let paths: Vec<&str> = doc.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, vec!["nested-ws/notes.txt"]);
}

#[tokio::test]
async fn git_sparse_checkout_declines_live_review_locally_and_over_ssh_but_allows_commit_diff() {
    let temp = TempDir::new("git-sparse-checkout");
    let repo = temp.path().join("repo");
    std::fs::create_dir_all(repo.join("a")).unwrap();
    std::fs::create_dir_all(repo.join("b")).unwrap();
    std::fs::write(repo.join("a/in_cone.txt"), "in\n").unwrap();
    std::fs::write(repo.join("b/out_of_cone.txt"), "out\n").unwrap();

    git_fixture(&repo, &["init", "-b", "main"]);
    git_fixture(&repo, &["add", "."]);
    git_fixture(&repo, &["commit", "-m", "base"]);
    git_fixture(&repo, &["sparse-checkout", "set", "a"]);
    assert!(!repo.join("b/out_of_cone.txt").exists());

    let local_err = get_vcs_diff(&repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect_err("sparse checkout live diff must be declined locally");
    assert!(
        local_err.to_string().to_lowercase().contains("sparse"),
        "expected sparse checkout error, got: {local_err}"
    );

    let remote = loopback_provider();
    let remote_err = remote
        .vcs_diff(repo.to_str().unwrap(), None, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect_err("sparse checkout live diff must be declined over SSH");
    assert!(
        remote_err.to_string().to_lowercase().contains("sparse"),
        "expected sparse checkout error over SSH, got: {remote_err}"
    );

    // Non-live revision diff must still succeed.
    let commit_doc = get_vcs_diff(
        &repo,
        &VcsDiffSpec::Revision { rev: "HEAD".into() },
        None,
    )
    .await
    .expect("committed revision diff in sparse checkout");
    assert_eq!(commit_doc.files.len(), 2);
}

#[tokio::test]
async fn broken_colocated_jj_repo_propagates_error_instead_of_falling_back_to_git() {
    let temp = TempDir::new("broken-jj-colocated");
    let repo = temp.path();
    run_jj(repo, &["git", "init", "--colocate"]).await;
    std::fs::write(repo.join("file.txt"), "base\n").unwrap();
    run_jj(repo, &["commit", "-m", "base"]).await;

    // Corrupt jj repo config so `jj root` fails with a config error (not "no jj repo").
    std::fs::write(repo.join(".jj/repo/config.toml"), "[[[not valid toml\n").unwrap();

    let err = get_vcs_diff(repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect_err("broken colocated jj repo must propagate jj error");
    match err {
        pt_fleet::FleetError::CommandFailed { command, .. } => {
            assert!(
                command.starts_with("jj "),
                "expected jj command failure, got: {command}"
            );
        }
        other => panic!("expected FleetError::CommandFailed from jj, got: {other:?}"),
    }
}

#[tokio::test]
async fn git_sha256_repo_supports_unborn_root_live_and_remote_diffs() {
    const SHA256_EMPTY_TREE: &str =
        "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";

    let temp = TempDir::new("git-sha256");
    let repo = temp.path();
    git_fixture(repo, &["init", "--object-format=sha256", "-b", "main"]);

    // Unborn HEAD working-copy diff.
    std::fs::write(repo.join("a.txt"), "first\n").unwrap();
    let unborn = get_vcs_diff(repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("unborn SHA-256 working copy diff");
    assert_eq!(
        unborn.snapshot.resolved_from_commit.as_deref(),
        Some(SHA256_EMPTY_TREE)
    );
    assert_eq!(find_file(&unborn, "a.txt").status, DiffFileStatus::Added);

    git_fixture(repo, &["add", "a.txt"]);
    git_fixture(repo, &["commit", "-m", "root"]);

    // Root commit diff.
    let root = get_vcs_diff(
        repo,
        &VcsDiffSpec::Revision { rev: "HEAD".into() },
        None,
    )
    .await
    .expect("root commit SHA-256 diff");
    assert_eq!(
        root.snapshot.resolved_from_commit.as_deref(),
        Some(SHA256_EMPTY_TREE)
    );
    assert_eq!(find_file(&root, "a.txt").status, DiffFileStatus::Added);

    // Live local and remote working-copy diff + vcs_file_lines.
    std::fs::write(repo.join("a.txt"), "first\nsecond\n").unwrap();
    std::fs::write(repo.join("b.txt"), "added\n").unwrap();
    let local = get_vcs_diff(repo, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("local SHA-256 live diff");
    assert_eq!(local.files.len(), 2);
    assert_eq!(
        local.snapshot.live_tree.as_deref().map(str::len),
        Some(64),
        "expected 64-char SHA-256 live_tree"
    );

    let remote = loopback_provider();
    let ssh = remote
        .vcs_diff(repo.to_str().unwrap(), None, &VcsDiffSpec::WorkingCopy, None)
        .await
        .expect("remote SHA-256 live diff");
    assert_eq!(local.files, ssh.files);
    assert_eq!(ssh.snapshot.live_tree, local.snapshot.live_tree);

    let lines = vcs_file_lines(repo, &local.snapshot, VcsDiffSide::New, "a.txt", 2, 2)
        .await
        .expect("SHA-256 live file lines");
    assert_eq!(lines.lines, ["second"]);
}

#[tokio::test]
async fn git_worktree_with_unrelated_jj_repo_preserves_git_backend_locally_and_over_ssh() {
    let temp = TempDir::new("git-wt-unrelated-jj");
    let repo = temp.path().join("repo");
    let wt = temp.path().join("wt");
    std::fs::create_dir_all(&repo).unwrap();

    git_fixture(&repo, &["init", "-b", "main"]);
    std::fs::write(repo.join("shared.txt"), "git-base\n").unwrap();
    git_fixture(&repo, &["add", "shared.txt"]);
    git_fixture(&repo, &["commit", "-m", "base"]);
    git_fixture(&repo, &["worktree", "add", "-b", "wt-branch", wt.to_str().unwrap()]);

    // Initialize an unrelated JJ repo inside the Git worktree.
    run_jj(&wt, &["git", "init"]).await;
    std::fs::write(wt.join("jj_only.txt"), "from-jj\n").unwrap();
    run_jj(&wt, &["commit", "-m", "jj commit"]).await;
    std::fs::write(wt.join("shared.txt"), "git-live\n").unwrap();

    let wt_key = std::fs::canonicalize(&wt)
        .unwrap()
        .to_string_lossy()
        .into_owned();

    // Local: workspace selection must preserve Git backend through diff() and lines().
    let local_doc = pt_fleet::get_vcs_diff_in_workspace(
        &repo,
        Some(&wt_key),
        &VcsDiffSpec::WorkingCopy,
        None,
    )
    .await
    .expect("local Git worktree diff must preserve Git backend");
    assert!(
        local_doc.snapshot.operation_id.is_none(),
        "expected Git snapshot (no jj operation_id), got: {:?}",
        local_doc.snapshot
    );
    let shared_file = find_file(&local_doc, "shared.txt");
    assert_eq!(shared_file.status, DiffFileStatus::Modified);

    let local_old = pt_fleet::vcs_file_lines_in_workspace(
        &repo,
        Some(&wt_key),
        &local_doc.snapshot,
        VcsDiffSide::Old,
        "shared.txt",
        1,
        1,
    )
    .await
    .expect("local Git worktree old file lines");
    assert_eq!(local_old.lines, ["git-base"]);

    let local_new = pt_fleet::vcs_file_lines_in_workspace(
        &repo,
        Some(&wt_key),
        &local_doc.snapshot,
        VcsDiffSide::New,
        "shared.txt",
        1,
        1,
    )
    .await
    .expect("local Git worktree new file lines");
    assert_eq!(local_new.lines, ["git-live"]);

    // SSH: same backend preservation through vcs_diff() and vcs_file_lines().
    let remote = loopback_provider();
    let ssh_doc = remote
        .vcs_diff(
            repo.to_str().unwrap(),
            Some(&wt_key),
            &VcsDiffSpec::WorkingCopy,
            None,
        )
        .await
        .expect("SSH Git worktree diff must preserve Git backend");
    assert!(ssh_doc.snapshot.operation_id.is_none());
    assert_eq!(ssh_doc.files, local_doc.files);

    let ssh_old = remote
        .vcs_file_lines(
            repo.to_str().unwrap(),
            Some(&wt_key),
            &ssh_doc.snapshot,
            VcsDiffSide::Old,
            "shared.txt",
            1..=1,
        )
        .await
        .expect("SSH Git worktree old file lines");
    assert_eq!(ssh_old.lines, ["git-base"]);
}

#[tokio::test]
async fn git_sparse_primary_worktree_allows_populated_linked_worktree_live_diff() {
    let temp = TempDir::new("git-sparse-primary-populated-wt");
    let repo = temp.path().join("repo");
    let wt = temp.path().join("wt");
    std::fs::create_dir_all(repo.join("a")).unwrap();
    std::fs::create_dir_all(repo.join("b")).unwrap();
    std::fs::write(repo.join("a/in_cone.txt"), "in\n").unwrap();
    std::fs::write(repo.join("b/out_of_cone.txt"), "out\n").unwrap();

    git_fixture(&repo, &["init", "-b", "main"]);
    git_fixture(&repo, &["add", "."]);
    git_fixture(&repo, &["commit", "-m", "base"]);
    git_fixture(&repo, &["worktree", "add", "-b", "full-wt", wt.to_str().unwrap()]);
    git_fixture(&repo, &["sparse-checkout", "set", "a"]);
    git_fixture(&wt, &["sparse-checkout", "disable"]);

    assert!(!repo.join("b/out_of_cone.txt").exists());
    assert!(wt.join("b/out_of_cone.txt").exists());

    std::fs::write(wt.join("b/out_of_cone.txt"), "out\nedited\n").unwrap();

    // Primary sparse worktree is still declined.
    let primary_err = pt_fleet::get_vcs_diff_in_workspace(
        &repo,
        None,
        &VcsDiffSpec::WorkingCopy,
        None,
    )
    .await
    .expect_err("sparse primary worktree live diff must still be declined");
    assert!(primary_err.to_string().to_lowercase().contains("sparse"));

    // Populated linked worktree must succeed locally and over SSH.
    let wt_key = std::fs::canonicalize(&wt)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let local_doc = pt_fleet::get_vcs_diff_in_workspace(
        &repo,
        Some(&wt_key),
        &VcsDiffSpec::WorkingCopy,
        None,
    )
    .await
    .expect("populated linked worktree live diff must succeed locally");
    assert_eq!(
        find_file(&local_doc, "b/out_of_cone.txt").status,
        DiffFileStatus::Modified
    );

    let remote = loopback_provider();
    let ssh_doc = remote
        .vcs_diff(
            repo.to_str().unwrap(),
            Some(&wt_key),
            &VcsDiffSpec::WorkingCopy,
            None,
        )
        .await
        .expect("populated linked worktree live diff must succeed over SSH");
    assert_eq!(ssh_doc.files, local_doc.files);
}

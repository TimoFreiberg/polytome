//! Integration tests for remote prompt history over `pt-ssh-helper --stdio` (Slice H10).
//!
//! All tests run against isolated temporary `HOME` and `XDG_*` directories and never
//! touch operator prompt history or config state.

use std::collections::HashSet;
use std::fs::File;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use pt_host::prompt_history::{
    parse_v2_file, PromptHistoryKind, PromptHistoryStore, PROMPT_HISTORY_DIR_NAME,
    PROMPT_HISTORY_FILE_NAME,
};
use pt_host::{
    read_frame, write_frame, ControlRequest, ControlResponse, FrameKind, HelperClient,
    MAX_FRAME_BYTES,
};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

fn helper_bin() -> &'static str {
    env!("CARGO_BIN_EXE_pt-ssh-helper")
}

struct PromptHistoryTestEnv {
    root: PathBuf,
    home: PathBuf,
    xdg_config_home: PathBuf,
    xdg_data_home: PathBuf,
    xdg_state_home: PathBuf,
    xdg_cache_home: PathBuf,
    project_root: PathBuf,
}

impl PromptHistoryTestEnv {
    fn new(label: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "pt-ssh-helper-prompt-history-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let home = root.join("home");
        let xdg_config_home = root.join("xdg-config");
        let xdg_data_home = root.join("xdg-data");
        let xdg_state_home = root.join("xdg-state");
        let xdg_cache_home = root.join("xdg-cache");
        let project_root = home.join("src").join("demo-repo");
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

    fn remote_history_base_dir(&self) -> PathBuf {
        self.xdg_config_home
            .join("polytoken")
            .join(PROMPT_HISTORY_DIR_NAME)
    }

    fn helper_command(&self) -> Command {
        let mut cmd = Command::new(helper_bin());
        cmd.env_remove("POLYTOKEN_CONFIG_PATH")
            .env_remove("POLYTOKEN_DATA_DIR")
            .env_remove("POLYTOKEN_DATA_PATH")
            .env("HOME", &self.home)
            .env("XDG_CONFIG_HOME", &self.xdg_config_home)
            .env("XDG_DATA_HOME", &self.xdg_data_home)
            .env("XDG_STATE_HOME", &self.xdg_state_home)
            .env("XDG_CACHE_HOME", &self.xdg_cache_home)
            .env("SHELL", "/bin/sh")
            .env("ENV", "/dev/null");
        cmd
    }

    async fn spawn_helper(&self) -> (tokio::process::Child, HelperClient) {
        let mut child = self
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
}

impl Drop for PromptHistoryTestEnv {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[tokio::test]
async fn prompt_history_roundtrip_tilde_and_config_override() {
    let env = PromptHistoryTestEnv::new("roundtrip");
    let (mut child, client) = env.spawn_helper().await;

    // 1. Append using a remote tilde path (`~/src/demo-repo`) and verify it lands under
    //    the helper's resolved XDG_CONFIG_HOME/polytoken/prompt_history root.
    let append_resp = match client
        .request(ControlRequest::PromptHistoryAppend {
            project_path: "~/src/demo-repo".to_string(),
            prompt: "Inspect remote build".to_string(),
            entry_id: Some("entry-1".to_string()),
            config_path_override: None,
        })
        .await
        .expect("append via helper")
    {
        ControlResponse::PromptHistoryAppend(resp) => resp,
        other => panic!("unexpected response: {other:?}"),
    };
    assert!(append_resp.appended);
    assert!(!append_resp.read_only);
    assert!(append_resp.notice.is_none());

    let store = PromptHistoryStore::new(Some(env.remote_history_base_dir()));
    let history_file = store
        .history_file_path(&env.project_root)
        .expect("history file path");
    assert!(
        history_file.exists(),
        "expected history file at {}",
        history_file.display()
    );
    let raw = std::fs::read_to_string(&history_file).expect("read prompt_prompt.txt");
    assert_eq!(
        raw,
        "{\"text\":\"Inspect remote build\",\"kind\":\"prompt\",\"seq\":0}\n"
    );

    // 2. Read back using the canonical path and verify exact match.
    let read_resp = match client
        .request(ControlRequest::PromptHistoryRead {
            project_path: env.project_root.to_string_lossy().into_owned(),
            config_path_override: None,
        })
        .await
        .expect("read via helper")
    {
        ControlResponse::PromptHistoryRead(resp) => resp,
        other => panic!("unexpected response: {other:?}"),
    };
    assert!(!read_resp.read_only);
    assert_eq!(read_resp.entries, vec!["Inspect remote build".to_string()]);

    // 3. Explicit config_path_override isolates history under the custom config root.
    let custom_cfg = env.root.join("custom-polytoken-config");
    std::fs::create_dir_all(&custom_cfg).unwrap();
    let custom_cfg_str = custom_cfg.to_string_lossy().into_owned();
    let override_append = match client
        .request(ControlRequest::PromptHistoryAppend {
            project_path: "~/src/demo-repo".to_string(),
            prompt: "Custom config entry".to_string(),
            entry_id: Some("custom-1".to_string()),
            config_path_override: Some(custom_cfg_str.clone()),
        })
        .await
        .expect("override append")
    {
        ControlResponse::PromptHistoryAppend(resp) => resp,
        other => panic!("unexpected response: {other:?}"),
    };
    assert!(override_append.appended);

    let override_read = match client
        .request(ControlRequest::PromptHistoryRead {
            project_path: "~/src/demo-repo".to_string(),
            config_path_override: Some(custom_cfg_str),
        })
        .await
        .expect("override read")
    {
        ControlResponse::PromptHistoryRead(resp) => resp,
        other => panic!("unexpected response: {other:?}"),
    };
    assert_eq!(override_read.entries, vec!["Custom config entry".to_string()]);

    // Default XDG store was not touched by the override append.
    assert_eq!(
        store.read(&env.project_root).entries,
        vec!["Inspect remote build".to_string()]
    );

    client.close();
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .expect("helper exit timeout")
        .expect("helper wait");
    assert!(status.success());
}

#[tokio::test]
async fn prompt_history_lock_contention_with_concurrent_processes_loses_zero_entries() {
    let env = PromptHistoryTestEnv::new("lock-contention");
    let store = PromptHistoryStore::new(Some(env.remote_history_base_dir()));
    let history_file = store
        .history_file_path(&env.project_root)
        .expect("history file path");
    let parent = history_file.parent().expect("history parent");
    std::fs::create_dir_all(parent).expect("create history dir");

    // 1. Verify that holding the native `.prompt_prompt.txt.lock` advisory lock from an
    //    external holder blocks `pt-ssh-helper` append until released (no bypass or corruption).
    let (mut child_a, client_a) = env.spawn_helper().await;
    let (mut child_b, client_b) = env.spawn_helper().await;
    let project_str = env.project_root.to_string_lossy().into_owned();

    let lock_path = parent.join(".prompt_prompt.txt.lock");
    let lock_file = File::create(&lock_path).expect("create lock file");
    lock_file.lock().expect("acquire external advisory lock");

    let blocked_client = client_a.clone();
    let blocked_project = project_str.clone();
    let blocked_append = tokio::spawn(async move {
        blocked_client
            .request(ControlRequest::PromptHistoryAppend {
                project_path: blocked_project,
                prompt: "waited-for-lock".to_string(),
                entry_id: Some("lock-gate-1".to_string()),
                config_path_override: None,
            })
            .await
    });

    // Give the helper a moment to reach the lock and confirm it has not written yet.
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(
        !history_file.exists(),
        "helper must block behind .prompt_prompt.txt.lock"
    );

    drop(lock_file);
    let gate_resp = tokio::time::timeout(Duration::from_secs(5), blocked_append)
        .await
        .expect("blocked append timed out after lock release")
        .expect("join blocked append")
        .expect("append RPC failed");
    match gate_resp {
        ControlResponse::PromptHistoryAppend(resp) => assert!(resp.appended),
        other => panic!("unexpected response: {other:?}"),
    }

    // 2. Now hammer the same remote `prompt_prompt.txt` concurrently from:
    //    - helper process A (25 appends + interleaved reads)
    //    - helper process B (25 appends + interleaved reads)
    //    - direct `PromptHistoryStore` writer simulating remote Polytoken TUI (25 appends)
    const PER_WRITER: usize = 25;
    let mut expected: HashSet<String> = HashSet::new();
    expected.insert("waited-for-lock".to_string());
    for i in 0..PER_WRITER {
        expected.insert(format!("helper-a-{i}"));
        expected.insert(format!("helper-b-{i}"));
        expected.insert(format!("tui-direct-{i}"));
    }

    let task_a = {
        let client = client_a.clone();
        let proj = project_str.clone();
        tokio::spawn(async move {
            for i in 0..PER_WRITER {
                let resp = client
                    .request(ControlRequest::PromptHistoryAppend {
                        project_path: proj.clone(),
                        prompt: format!("helper-a-{i}"),
                        entry_id: Some(format!("a-{i}")),
                        config_path_override: None,
                    })
                    .await
                    .expect("helper A append");
                match resp {
                    ControlResponse::PromptHistoryAppend(r) => {
                        assert!(r.appended && !r.read_only, "helper A resp={r:?}");
                    }
                    other => panic!("unexpected resp: {other:?}"),
                }
                if i % 5 == 0 {
                    let read = client
                        .request(ControlRequest::PromptHistoryRead {
                            project_path: proj.clone(),
                            config_path_override: None,
                        })
                        .await
                        .expect("helper A read");
                    match read {
                        ControlResponse::PromptHistoryRead(r) => {
                            assert!(!r.read_only, "concurrent read saw corrupt file: {:?}", r.notice);
                        }
                        other => panic!("unexpected read resp: {other:?}"),
                    }
                }
            }
        })
    };

    let task_b = {
        let client = client_b.clone();
        let proj = project_str.clone();
        tokio::spawn(async move {
            for i in 0..PER_WRITER {
                let resp = client
                    .request(ControlRequest::PromptHistoryAppend {
                        project_path: proj.clone(),
                        prompt: format!("helper-b-{i}"),
                        entry_id: Some(format!("b-{i}")),
                        config_path_override: None,
                    })
                    .await
                    .expect("helper B append");
                match resp {
                    ControlResponse::PromptHistoryAppend(r) => {
                        assert!(r.appended && !r.read_only, "helper B resp={r:?}");
                    }
                    other => panic!("unexpected resp: {other:?}"),
                }
            }
        })
    };

    let task_tui = {
        let tui_store = store.clone();
        let tui_project = env.project_root.clone();
        tokio::task::spawn_blocking(move || {
            for i in 0..PER_WRITER {
                let r = tui_store
                    .append(&tui_project, &format!("tui-direct-{i}"))
                    .expect("TUI direct append");
                assert!(r.appended && !r.read_only, "TUI resp={r:?}");
            }
        })
    };

    tokio::try_join!(task_a, task_b, task_tui).expect("all concurrent writers finish cleanly");

    // Verify zero lost or corrupted entries on disk and valid NDJSON PromptHistoryRecordV2.
    let raw = std::fs::read_to_string(&history_file).expect("read final prompt_prompt.txt");
    let records = parse_v2_file(&raw).expect("final file must be valid V2 NDJSON");
    assert_eq!(records.len(), expected.len(), "zero entries may be lost");
    for rec in &records {
        assert_eq!(rec.kind, PromptHistoryKind::Prompt);
    }
    let actual: HashSet<String> = records.into_iter().map(|r| r.text).collect();
    assert_eq!(actual, expected);

    // Confirm helper read matches disk.
    let final_read = match client_a
        .request(ControlRequest::PromptHistoryRead {
            project_path: project_str,
            config_path_override: None,
        })
        .await
        .expect("final read")
    {
        ControlResponse::PromptHistoryRead(r) => r,
        other => panic!("unexpected resp: {other:?}"),
    };
    assert!(!final_read.read_only);
    assert_eq!(
        final_read.entries.into_iter().collect::<HashSet<_>>(),
        expected
    );

    client_a.close();
    client_b.close();
    let _ = tokio::time::timeout(Duration::from_secs(3), child_a.wait()).await;
    let _ = tokio::time::timeout(Duration::from_secs(3), child_b.wait()).await;
}

#[tokio::test]
async fn prompt_history_disconnect_lost_reply_deduplicates_across_reconnect() {
    let env = PromptHistoryTestEnv::new("disconnect-dedup");
    let store = PromptHistoryStore::new(Some(env.remote_history_base_dir()));
    let project_str = env.project_root.to_string_lossy().into_owned();

    // 1. Spawn helper #1 behind a duplex proxy that forwards the PromptHistoryAppend request
    //    to the helper, waits for the helper's ControlResponse frame (proving the append
    //    committed on disk), and then DROPS the reply and severs the connection to simulate
    //    an SSH disconnect losing an in-flight append reply.
    let mut child1 = env
        .helper_command()
        .arg("--stdio")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn helper #1");
    let mut helper1_stdin = child1.stdin.take().expect("helper #1 stdin");
    let helper1_stdout = child1.stdout.take().expect("helper #1 stdout");

    let (client_read, mut proxy_to_client) = tokio::io::duplex(64 * 1024);
    let (mut proxy_from_client, client_write) = tokio::io::duplex(64 * 1024);

    let proxy_task = tokio::spawn(async move {
        // Forward the opening ready marker line verbatim.
        let mut stdout_reader = BufReader::new(helper1_stdout);
        let mut ready_line = String::new();
        stdout_reader
            .read_line(&mut ready_line)
            .await
            .expect("read ready marker");
        proxy_to_client
            .write_all(ready_line.as_bytes())
            .await
            .expect("forward ready marker");
        proxy_to_client.flush().await.expect("flush ready marker");

        // Forward one ControlRequest frame from client -> helper #1.
        let req_frame = read_frame(&mut proxy_from_client, MAX_FRAME_BYTES)
            .await
            .expect("read client frame")
            .expect("request frame present");
        write_frame(&mut helper1_stdin, &req_frame, MAX_FRAME_BYTES)
            .await
            .expect("forward request frame");
        helper1_stdin.flush().await.expect("flush request frame");

        // Wait for helper #1 to emit its ControlResponse (entry is now durably on disk),
        // then DROP the reply and close both ends to simulate an SSH disconnect!
        let resp_frame = read_frame(&mut stdout_reader, MAX_FRAME_BYTES)
            .await
            .expect("read helper #1 response")
            .expect("response frame present");
        assert_eq!(resp_frame.kind, FrameKind::ControlResponse);
        drop(proxy_to_client);
        drop(helper1_stdin);
    });

    let client1 = HelperClient::connect(client_read, client_write)
        .await
        .expect("connect through proxy");

    let lost_err = client1
        .request(ControlRequest::PromptHistoryAppend {
            project_path: project_str.clone(),
            prompt: "deploy release".to_string(),
            entry_id: Some("dedup-entry-42".to_string()),
            config_path_override: None,
        })
        .await
        .expect_err("in-flight append must fail when SSH drops the reply");
    let _ = lost_err;
    proxy_task.await.expect("proxy task finished");
    let _ = tokio::time::timeout(Duration::from_secs(3), child1.wait()).await;

    // Confirm helper #1 did commit the entry before the reply was lost.
    assert_eq!(
        store.read(&env.project_root).entries,
        vec!["deploy release".to_string()]
    );

    // 2. Interleave a different prompt from another process (e.g. remote Polytoken TUI) so
    //    "deploy release" is NO LONGER the last entry — naive consecutive-duplicate suppression
    //    alone would fail to prevent a duplicate here!
    let interleaved = store
        .append(&env.project_root, "interleaved tui prompt")
        .expect("interleaved append");
    assert!(interleaved.appended);

    // 3. Reconnect to a brand-new helper #2 process and retry with the SAME entry_id.
    let (mut child2, client2) = env.spawn_helper().await;
    let retry_resp = match client2
        .request(ControlRequest::PromptHistoryAppend {
            project_path: project_str.clone(),
            prompt: "deploy release".to_string(),
            entry_id: Some("dedup-entry-42".to_string()),
            config_path_override: None,
        })
        .await
        .expect("retry append on reconnected helper")
    {
        ControlResponse::PromptHistoryAppend(r) => r,
        other => panic!("unexpected resp: {other:?}"),
    };
    assert!(
        !retry_resp.appended,
        "retry with same entry_id after disconnect must not append a duplicate"
    );
    assert!(!retry_resp.read_only);

    let after_retry = match client2
        .request(ControlRequest::PromptHistoryRead {
            project_path: project_str.clone(),
            config_path_override: None,
        })
        .await
        .expect("read after retry")
    {
        ControlResponse::PromptHistoryRead(r) => r,
        other => panic!("unexpected resp: {other:?}"),
    };
    assert_eq!(
        after_retry.entries,
        vec![
            "deploy release".to_string(),
            "interleaved tui prompt".to_string(),
        ]
    );

    // 4. A genuinely new send of the same text with a NEW entry_id still appends normally.
    let fresh_resp = match client2
        .request(ControlRequest::PromptHistoryAppend {
            project_path: project_str.clone(),
            prompt: "deploy release".to_string(),
            entry_id: Some("dedup-entry-99".to_string()),
            config_path_override: None,
        })
        .await
        .expect("fresh append with new entry_id")
    {
        ControlResponse::PromptHistoryAppend(r) => r,
        other => panic!("unexpected resp: {other:?}"),
    };
    assert!(fresh_resp.appended);

    let final_read = match client2
        .request(ControlRequest::PromptHistoryRead {
            project_path: project_str,
            config_path_override: None,
        })
        .await
        .expect("final read")
    {
        ControlResponse::PromptHistoryRead(r) => r,
        other => panic!("unexpected resp: {other:?}"),
    };
    assert_eq!(
        final_read.entries,
        vec![
            "deploy release".to_string(),
            "interleaved tui prompt".to_string(),
            "deploy release".to_string(),
        ]
    );

    // Verify prompt_prompt.txt on disk still contains only clean PromptHistoryRecordV2 lines.
    let history_file = store
        .history_file_path(&env.project_root)
        .expect("history file");
    assert_eq!(
        history_file.file_name().and_then(|n| n.to_str()),
        Some(PROMPT_HISTORY_FILE_NAME)
    );
    let parsed = parse_v2_file(&std::fs::read_to_string(&history_file).unwrap())
        .expect("prompt_prompt.txt remains valid upstream V2 NDJSON");
    assert_eq!(parsed.len(), 3);

    client2.close();
    let _ = tokio::time::timeout(Duration::from_secs(3), child2.wait()).await;
}

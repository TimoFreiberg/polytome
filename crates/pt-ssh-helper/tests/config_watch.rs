//! End-to-end tests for remote config watching and deterministic config fingerprinting
//! over a real `pt-ssh-helper --stdio` child process.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use pt_host::{
    compute_config_fingerprint, ControlRequest, ControlResponse, HelperClient, HelperEvent,
    HELPER_PROTOCOL_VERSION,
};
use tokio::process::Command;

fn helper_bin() -> &'static str {
    env!("CARGO_BIN_EXE_pt-ssh-helper")
}

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "pt-ssh-helper-cfgwatch-{label}-{}",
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

async fn spawn_helper_in_env(
    home: &Path,
    xdg_config: &Path,
) -> (tokio::process::Child, HelperClient) {
    let mut cmd = Command::new(helper_bin());
    cmd.arg("--stdio")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .env("HOME", home)
        .env("XDG_CONFIG_HOME", xdg_config)
        .env_remove("POLYTOKEN_CONFIG_PATH")
        .env_remove("POLYTOKEN_DATA_PATH")
        .env_remove("POLYTOKEN_DATA_DIR");
    let mut child = cmd.spawn().expect("spawn pt-ssh-helper --stdio");
    let stdin = child.stdin.take().expect("helper stdin");
    let stdout = child.stdout.take().expect("helper stdout");
    let client = HelperClient::connect(stdout, stdin)
        .await
        .expect("connect to pt-ssh-helper");
    (child, client)
}

#[tokio::test]
async fn config_watch_emits_changes_deterministic_fingerprint_stops_and_exits_cleanly() {
    let iso = TempDir::new("live-watch");
    let home = iso.path().join("home");
    let xdg_config = iso.path().join("xdg-config");
    let cfg_dir = xdg_config.join("polytoken");
    let cfg_file = cfg_dir.join("config.yaml");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&cfg_dir).unwrap();
    std::fs::write(&cfg_file, "provider: initial\n").unwrap();

    let (mut child, client) = spawn_helper_in_env(&home, &xdg_config).await;

    let hello = client
        .request(ControlRequest::Hello {
            client_protocol_version: HELPER_PROTOCOL_VERSION,
            config_path_override: None,
        })
        .await
        .expect("Hello");
    match hello {
        ControlResponse::Hello { config_root, .. } => {
            assert_eq!(config_root.as_deref(), cfg_dir.to_str());
        }
        other => panic!("unexpected Hello response: {other:?}"),
    }

    let mut events = client.subscribe_events();
    let started = client
        .request(ControlRequest::ConfigWatchStart {
            config_path_override: None,
            debounce_ms: Some(40),
        })
        .await
        .expect("ConfigWatchStart");

    let initial_fp = match started {
        ControlResponse::ConfigWatchStarted {
            status,
            fingerprint,
        } => {
            assert!(status.active, "config watch should be active: {status:?}");
            assert_eq!(status.config_path.as_deref(), cfg_file.to_str());
            fingerprint.expect("initial fingerprint")
        }
        other => panic!("unexpected ConfigWatchStart response: {other:?}"),
    };
    assert_eq!(initial_fp, compute_config_fingerprint(&cfg_file));

    // Edit config.yaml and wait for HelperEvent::ConfigChanged with updated fingerprint.
    std::fs::write(&cfg_file, "provider: updated-v2\n").unwrap();
    let changed_fp = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            match events.recv().await.expect("event stream open") {
                HelperEvent::ConfigChanged {
                    config_path,
                    generation,
                    fingerprint,
                } => {
                    assert_eq!(config_path.as_deref(), cfg_file.to_str());
                    assert!(generation >= 1);
                    break fingerprint.expect("fingerprint on ConfigChanged");
                }
                _ => continue,
            }
        }
    })
    .await
    .expect("timed out waiting for ConfigChanged");

    assert_ne!(changed_fp, initial_fp);
    assert_eq!(changed_fp, compute_config_fingerprint(&cfg_file));

    // ConfigFingerprint RPC returns the exact same deterministic fingerprint.
    match client
        .request(ControlRequest::ConfigFingerprint {
            config_path_override: None,
        })
        .await
        .expect("ConfigFingerprint")
    {
        ControlResponse::ConfigFingerprint {
            config_path,
            fingerprint,
        } => {
            assert_eq!(config_path.as_deref(), cfg_file.to_str());
            assert_eq!(fingerprint.as_deref(), Some(changed_fp.as_str()));
        }
        other => panic!("unexpected ConfigFingerprint response: {other:?}"),
    }

    // Stop config watch; further edits must not emit ConfigChanged.
    match client
        .request(ControlRequest::ConfigWatchStop)
        .await
        .expect("ConfigWatchStop")
    {
        ControlResponse::Ok => {}
        other => panic!("unexpected ConfigWatchStop response: {other:?}"),
    }
    std::fs::write(&cfg_file, "provider: after-stop\n").unwrap();
    let unexpected = tokio::time::timeout(Duration::from_millis(250), async {
        loop {
            match events.recv().await {
                Ok(HelperEvent::ConfigChanged { .. }) => break true,
                Ok(_) => continue,
                Err(_) => break false,
            }
        }
    })
    .await;
    assert!(
        unexpected.is_err(),
        "ConfigWatchStop must suppress subsequent ConfigChanged events"
    );

    // Closing client closes helper stdin -> helper exits cleanly with status 0.
    client.close();
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .expect("helper exit timeout")
        .expect("helper wait");
    assert!(
        status.success(),
        "helper must exit 0 on stdin EOF after config watch: {status}"
    );
}

#[tokio::test]
async fn config_fingerprint_is_stable_across_restarts_and_detects_offline_edits_and_overrides() {
    let iso = TempDir::new("restart-offline");
    let home = iso.path().join("home");
    let xdg_config = iso.path().join("xdg-config");
    let override_dir = iso.path().join("custom-polytoken-cfg");
    let override_file = override_dir.join("config.yaml");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&xdg_config).unwrap();
    std::fs::create_dir_all(&override_dir).unwrap();
    std::fs::write(&override_file, "provider: alpha\n").unwrap();

    // First helper instance with config_path_override in Hello.
    let (mut child1, client1) = spawn_helper_in_env(&home, &xdg_config).await;
    let _ = client1
        .request(ControlRequest::Hello {
            client_protocol_version: HELPER_PROTOCOL_VERSION,
            config_path_override: Some(override_dir.to_string_lossy().into_owned()),
        })
        .await
        .expect("Hello 1");
    let fp1 = match client1
        .request(ControlRequest::ConfigWatchStart {
            config_path_override: None,
            debounce_ms: Some(40),
        })
        .await
        .expect("ConfigWatchStart 1")
    {
        ControlResponse::ConfigWatchStarted {
            status,
            fingerprint,
        } => {
            assert!(status.active);
            assert_eq!(status.config_path.as_deref(), override_file.to_str());
            fingerprint.expect("fp1")
        }
        other => panic!("unexpected response: {other:?}"),
    };
    client1.close();
    let _ = tokio::time::timeout(Duration::from_secs(3), child1.wait()).await;

    // Second helper instance with NO offline edit -> identical fingerprint.
    let (mut child2, client2) = spawn_helper_in_env(&home, &xdg_config).await;
    let _ = client2
        .request(ControlRequest::Hello {
            client_protocol_version: HELPER_PROTOCOL_VERSION,
            config_path_override: Some(override_dir.to_string_lossy().into_owned()),
        })
        .await
        .expect("Hello 2");
    let fp2 = match client2
        .request(ControlRequest::ConfigWatchStart {
            config_path_override: None,
            debounce_ms: Some(40),
        })
        .await
        .expect("ConfigWatchStart 2")
    {
        ControlResponse::ConfigWatchStarted { fingerprint, .. } => fingerprint.expect("fp2"),
        other => panic!("unexpected response: {other:?}"),
    };
    assert_eq!(fp1, fp2, "fingerprint must be deterministic across restarts");
    client2.close();
    let _ = tokio::time::timeout(Duration::from_secs(3), child2.wait()).await;

    // Offline edit while helper is disconnected.
    std::fs::write(&override_file, "provider: beta-offline-edit\n").unwrap();

    // Third helper instance -> fingerprint differs, catching the offline edit.
    let (mut child3, client3) = spawn_helper_in_env(&home, &xdg_config).await;
    let _ = client3
        .request(ControlRequest::Hello {
            client_protocol_version: HELPER_PROTOCOL_VERSION,
            config_path_override: Some(override_dir.to_string_lossy().into_owned()),
        })
        .await
        .expect("Hello 3");
    let fp3 = match client3
        .request(ControlRequest::ConfigWatchStart {
            config_path_override: None,
            debounce_ms: Some(40),
        })
        .await
        .expect("ConfigWatchStart 3")
    {
        ControlResponse::ConfigWatchStarted { fingerprint, .. } => fingerprint.expect("fp3"),
        other => panic!("unexpected response: {other:?}"),
    };
    assert_ne!(fp3, fp2, "offline edit must change fingerprint on reconnect");
    client3.close();
    let _ = tokio::time::timeout(Duration::from_secs(3), child3.wait()).await;
}

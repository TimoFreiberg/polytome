#![cfg(unix)]

use std::collections::BTreeMap;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use pt_fleet::{
    AmbientConfigEnv, ExportSessionFormat, FleetError, LocalHostProvider, ShellEnvOptions,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "pt-fleet-shell-env-{prefix}-{}",
            Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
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

fn write_executable(path: &Path, script: &str) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("create script parent");
    }
    std::fs::write(path, script).expect("write script");
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("chmod script");
}

fn probe_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_pt-env-probe"))
}

/// Spawn a minimal HTTP health responder so `LocalHostProvider::create_session` and
/// `resume_session` observe a live local daemon without needing an external `polytoken` binary.
async fn spawn_health_responder(token: String) -> (u16, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind health listener");
    let port = listener.local_addr().expect("local_addr").port();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let expected_auth = format!("authorization: bearer {token}");
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                let body = r#"{"status":"ok"}"#;
                let resp = if req.contains(&expected_auth) {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    )
                } else {
                    "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_string()
                };
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });
    (port, handle)
}

fn write_credential_file(path: &Path, token: &str) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("mkdir cred parent");
    }
    let body = serde_json::json!({
        "version": 1,
        "kind": "polytoken-daemon-credential",
        "token": token,
    });
    std::fs::write(path, serde_json::to_string(&body).expect("json")).expect("write cred");
}

/// Create a recording fixture `polytoken` binary that logs its argv and selected env vars
/// to `record_file` and simulates `new`, `continue`, and `export-session`.
fn write_recording_polytoken(
    bin_path: &Path,
    record_file: &Path,
    health_port: u16,
    cred_path: &Path,
) {
    let script = format!(
        r#"#!/bin/sh
set -eu
RECORD="{record}"
PORT="{port}"
CRED="{cred}"
PYTHON_BIN="$(command -v python3 || echo /usr/bin/python3)"
"$PYTHON_BIN" - "$RECORD" "$@" <<'PY'
import json, os, sys
record_path = sys.argv[1]
argv = sys.argv[2:]
keys = [
    "TEST_API_KEY",
    "TEST_MULTILINE_CERT",
    "TEST_PASS_ENV_TOKEN",
    "TEST_INHERITED_KEY",
    "UNREQUESTED_SHELL_SECRET",
    "DYLD_INSERT_LIBRARIES",
    "LD_PRELOAD",
    "POLYTOKEN_DATA_PATH",
    "POLYTOKEN_CONFIG_PATH",
    "PATH",
]
entry = {{
    "argv": argv,
    "env": {{k: os.environ.get(k) for k in keys if k in os.environ}},
}}
with open(record_path, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(entry) + "\n")
PY

DATA_DIR="${{POLYTOKEN_DATA_PATH:?missing POLYTOKEN_DATA_PATH}}"
# Parse subcommand:
#   --working-dir <dir> new --no-attach
#   continue <session_id> --no-attach
#   export-session <session_id> --format <html|tar> --output-file <path> --force
if [ "${{1:-}}" = "--working-dir" ]; then
    WORKDIR="$2"
    shift 2
fi
SUBCMD="${{1:-}}"
case "$SUBCMD" in
    new)
        SID="sess-new-1"
        SDIR="$DATA_DIR/sessions-v1/$SID"
        mkdir -p "$SDIR"
        printf '{{"session_id":"%s","project_path":"%s","title":"New Session"}}\n' "$SID" "${{WORKDIR:-/tmp}}" > "$SDIR/session.json"
        printf '{{"session_id":"%s","port":%s,"project_path":"%s","credential_file_path":"%s"}}\n' "$SID" "$PORT" "${{WORKDIR:-/tmp}}" "$CRED" > "$SDIR/record.json"
        echo "session_id=$SID"
        ;;
    continue)
        SID="$2"
        SDIR="$DATA_DIR/sessions-v1/$SID"
        mkdir -p "$SDIR"
        printf '{{"session_id":"%s","project_path":"/tmp/proj","title":"Resumed Session"}}\n' "$SID" > "$SDIR/session.json"
        printf '{{"session_id":"%s","port":%s,"project_path":"/tmp/proj","credential_file_path":"%s"}}\n' "$SID" "$PORT" "$CRED" > "$SDIR/record.json"
        ;;
    export-session)
        SID="$2"
        OUT=""
        shift 2
        while [ "$#" -gt 0 ]; do
            if [ "$1" = "--output-file" ]; then
                OUT="$2"
                shift 2
            else
                shift
            fi
        done
        printf '<html><body>exported %s</body></html>\n' "$SID" > "$OUT"
        ;;
    *)
        echo "unexpected subcommand: $SUBCMD" >&2
        exit 2
        ;;
esac
"#,
        record = record_file.display(),
        port = health_port,
        cred = cred_path.display(),
    );
    write_executable(bin_path, &script);
}

fn read_recorded_invocations(record_file: &Path) -> Vec<serde_json::Value> {
    let raw = std::fs::read_to_string(record_file).expect("read record file");
    raw.lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("parse recorded json"))
        .collect()
}

#[tokio::test]
async fn zsh_fake_shell_hydrates_noise_multiline_and_pass_env_across_all_three_spawn_paths() {
    let tmp = TempDir::new("all-three-paths");
    let data_dir = tmp.path().join("data");
    let config_dir = tmp.path().join("config");
    let project_dir = tmp.path().join("project");
    let export_dir = tmp.path().join("exports");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&config_dir).unwrap();
    std::fs::create_dir_all(&project_dir).unwrap();

    // Trusted local config requiring TEST_API_KEY, TEST_MULTILINE_CERT, TEST_INHERITED_KEY,
    // and explicit pass_env TEST_PASS_ENV_TOKEN, plus blocked vars & defaults & comments.
    std::fs::write(
        config_dir.join("config.yaml"),
        r#"
# Commented secret: ${NEVER_QUERY_COMMENTED}
version: 4
providers:
  p1:
    auth:
      type: static_key
      key: ${TEST_API_KEY}
  p2:
    cert: $TEST_MULTILINE_CERT
    inherited: ${TEST_INHERITED_KEY}
    optional: "${OPTIONAL_WITH_DEFAULT:-fallback-ok}"
    blocked: "${DYLD_INSERT_LIBRARIES}:${PATH}"
mcp_servers:
  gh:
    transport: stdio
    command: mcp-gh
    pass_env:
      - TEST_PASS_ENV_TOKEN
      - PATH
      - DYLD_LIBRARY_PATH
"#,
    )
    .unwrap();

    let shell_log = tmp.path().join("shell-args.log");
    let fake_zsh = tmp.path().join("shells/zsh");
    write_executable(
        &fake_zsh,
        &format!(
            r#"#!/bin/sh
# Record exact args received by zsh
printf '%s\n' "$@" > "{shell_log}"
# Emit noisy startup banners on BOTH stdout and stderr
echo "oh-my-zsh startup banner with noise"
echo "stderr warning: SECRET_STDERR_NOISE" >&2
# Export requested + unrequested + blocked + conflicting inherited values
export TEST_API_KEY="sk-from-zsh-999"
export TEST_MULTILINE_CERT="-----BEGIN CERT-----
line-two-secret
-----END CERT-----"
export TEST_PASS_ENV_TOKEN="ghp-from-zsh-pass-env"
export TEST_INHERITED_KEY="shell-must-not-override-inherited"
export UNREQUESTED_SHELL_SECRET="must-never-leak-to-child"
export DYLD_INSERT_LIBRARIES="/tmp/evil.dylib"
export PATH="/tmp/evil-path"
# Execute the fixed -c command just like real zsh
exec /bin/sh -c "$4" "$5" "$6" "$7" "$8" "$9" "${{10:-}}"
"#,
            shell_log = shell_log.display()
        ),
    );

    let token = "test-daemon-token-12345".to_string();
    let cred_path = tmp.path().join("credential.json");
    write_credential_file(&cred_path, &token);
    let (port, _server) = spawn_health_responder(token).await;

    let record_file = tmp.path().join("recorded-spawns.jsonl");
    let fake_polytoken = tmp.path().join("bin/polytoken");
    write_recording_polytoken(&fake_polytoken, &record_file, port, &cred_path);

    let mut inherited = BTreeMap::new();
    inherited.insert(
        "TEST_INHERITED_KEY".to_string(),
        "inherited-value-wins".to_string(),
    );

    let provider = LocalHostProvider::new(&data_dir, &fake_polytoken)
        .with_data_dir_override(true)
        .with_config_dir_override(Some(config_dir.clone()))
        .with_shell_env_options(ShellEnvOptions {
            shell_override: Some(fake_zsh),
            helper_bin_override: Some(probe_bin()),
            inherited_env_override: Some(inherited),
            ..ShellEnvOptions::default()
        });

    // 1. Spawn path: `new` (`create_session`)
    let skills = data_dir.join("bundled skills");
    let created = provider
        .create_session(&project_dir, None, None, None, Some(&skills))
        .await
        .expect("create_session should succeed");
    assert_eq!(created.session_id(), "sess-new-1");

    // 2. Spawn path: `continue` (`resume_session`)
    let resumed = provider
        .resume_session("sess-resume-2")
        .await
        .expect("resume_session should succeed");
    assert_eq!(resumed.session_id(), "sess-resume-2");

    // 3. Spawn path: `export-session` (`export_session`)
    let exported = provider
        .export_session("sess-export-3", &export_dir, ExportSessionFormat::Html)
        .await
        .expect("export_session should succeed");
    assert!(exported.is_file());

    // Verify zsh was invoked with `-l -i -c` and fixed command without interpolated config.
    let shell_args: Vec<String> = std::fs::read_to_string(&shell_log)
        .expect("read shell log")
        .lines()
        .map(str::to_string)
        .collect();
    assert_eq!(shell_args[0], "-l");
    assert_eq!(shell_args[1], "-i");
    assert_eq!(shell_args[2], "-c");
    assert_eq!(shell_args[3], r#"exec "$0" __pt-env-probe "$@""#);
    assert_eq!(shell_args[4], probe_bin().to_string_lossy());
    // Inherited var must NOT be requested from shell; optional var must NOT be requested.
    assert!(!shell_args.contains(&"TEST_INHERITED_KEY".to_string()));
    assert!(!shell_args.contains(&"OPTIONAL_WITH_DEFAULT".to_string()));
    assert!(!shell_args.contains(&"DYLD_INSERT_LIBRARIES".to_string()));
    assert!(!shell_args.contains(&"PATH".to_string()));

    // Verify ALL THREE spawn invocations received hydrated missing vars, multiline value,
    // preserved POLYTOKEN_DATA_PATH & augmented PATH, and NEVER received blocked or unrequested vars.
    let invocations = read_recorded_invocations(&record_file);
    assert_eq!(invocations.len(), 3, "expected 3 recorded spawns");
    assert_eq!(
        invocations[0]["argv"],
        serde_json::json!(["--working-dir", project_dir, "new", "--no-attach", "--skills-dir", skills])
    );
    assert_eq!(
        invocations[1]["argv"],
        serde_json::json!(["continue", "sess-resume-2", "--no-attach"])
    );
    for (idx, inv) in invocations.iter().enumerate() {
        let env = inv["env"].as_object().expect("env object");
        assert_eq!(
            env.get("TEST_API_KEY").and_then(|v| v.as_str()),
            Some("sk-from-zsh-999"),
            "spawn {idx} missing TEST_API_KEY"
        );
        assert_eq!(
            env.get("TEST_MULTILINE_CERT").and_then(|v| v.as_str()),
            Some("-----BEGIN CERT-----\nline-two-secret\n-----END CERT-----"),
            "spawn {idx} multiline cert mismatch"
        );
        assert_eq!(
            env.get("TEST_PASS_ENV_TOKEN").and_then(|v| v.as_str()),
            Some("ghp-from-zsh-pass-env"),
            "spawn {idx} missing TEST_PASS_ENV_TOKEN"
        );
        assert!(
            !env.contains_key("UNREQUESTED_SHELL_SECRET"),
            "spawn {idx} leaked unrequested shell var"
        );
        assert!(
            !env.contains_key("DYLD_INSERT_LIBRARIES"),
            "spawn {idx} allowed blocked DYLD_INSERT_LIBRARIES"
        );
        assert_ne!(
            env.get("TEST_INHERITED_KEY").and_then(|v| v.as_str()),
            Some("shell-must-not-override-inherited"),
            "spawn {idx} overwrote inherited var"
        );
        assert_eq!(
            env.get("POLYTOKEN_DATA_PATH").and_then(|v| v.as_str()),
            Some(data_dir.to_string_lossy().as_ref()),
            "spawn {idx} missing POLYTOKEN_DATA_PATH"
        );
        let child_path = env
            .get("PATH")
            .and_then(|v| v.as_str())
            .expect("PATH present");
        assert!(
            !child_path.contains("/tmp/evil-path"),
            "spawn {idx} allowed shell to override PATH"
        );
    }
}

#[tokio::test]
async fn fish_fake_shell_invocation_uses_fish_argv_syntax_and_hydrates_vars() {
    let tmp = TempDir::new("fish-shell");
    let config_dir = tmp.path().join("config");
    std::fs::create_dir_all(&config_dir).unwrap();
    std::fs::write(
        config_dir.join("config.yaml"),
        "providers:\n  p:\n    auth:\n      key: ${FISH_ONLY_KEY}\n",
    )
    .unwrap();

    let args_log = tmp.path().join("fish-args.log");
    let fake_fish = tmp.path().join("shells/fish");
    // Simulate fish's `-l -i -c 'exec $argv[1] __pt-env-probe $argv[2..-1]' <helper> <nonce> <var>`
    write_executable(
        &fake_fish,
        &format!(
            r#"#!/bin/sh
printf '%s\n' "$@" > "{args_log}"
echo "Welcome to fish, the friendly interactive shell"
export FISH_ONLY_KEY="fish-secret-42"
# $1=-l $2=-i $3=-c $4=<fish cmd> $5=<helper> $6=<nonce> $7=<var>
HELPER="$5"
shift 5
exec "$HELPER" __pt-env-probe "$@"
"#,
            args_log = args_log.display()
        ),
    );

    let resolved = pt_fleet::resolve_missing_polytoken_child_env(
        Some(&config_dir),
        None,
        &ShellEnvOptions {
            shell_override: Some(fake_fish),
            helper_bin_override: Some(probe_bin()),
            inherited_env_override: Some(BTreeMap::new()),
            ..ShellEnvOptions::default()
        },
    )
    .await
    .expect("fish probe should succeed");

    assert_eq!(
        resolved.get("FISH_ONLY_KEY").map(String::as_str),
        Some("fish-secret-42")
    );
    let logged: Vec<String> = std::fs::read_to_string(&args_log)
        .unwrap()
        .lines()
        .map(str::to_string)
        .collect();
    assert_eq!(logged[0], "-l");
    assert_eq!(logged[1], "-i");
    assert_eq!(logged[2], "-c");
    assert_eq!(logged[3], "exec $argv[1] __pt-env-probe $argv[2..-1]");
    assert_eq!(logged[4], probe_bin().to_string_lossy());
    assert_eq!(logged[6], "FISH_ONLY_KEY");
}

#[tokio::test]
async fn skips_shell_completely_when_nothing_is_missing_or_isolated_without_config_override() {
    let tmp = TempDir::new("skip-shell");
    let config_dir = tmp.path().join("config");
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&config_dir).unwrap();
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::write(
        config_dir.join("config.yaml"),
        "providers:\n  p:\n    auth:\n      key: ${ALREADY_SET_KEY}\n    url: \"${OPT_VAR:-default}\"\n",
    )
    .unwrap();

    let sentinel = tmp.path().join("shell-was-called");
    let fake_zsh = tmp.path().join("shells/zsh");
    write_executable(
        &fake_zsh,
        &format!(
            "#!/bin/sh\ntouch \"{}\"\nexit 1\n",
            sentinel.display()
        ),
    );

    // Case 1: ALREADY_SET_KEY is inherited -> shell must NOT be called.
    let mut inherited = BTreeMap::new();
    inherited.insert("ALREADY_SET_KEY".to_string(), "present".to_string());
    let resolved = pt_fleet::resolve_missing_polytoken_child_env(
        Some(&config_dir),
        None,
        &ShellEnvOptions {
            shell_override: Some(fake_zsh.clone()),
            helper_bin_override: Some(probe_bin()),
            inherited_env_override: Some(inherited),
            ..ShellEnvOptions::default()
        },
    )
    .await
    .expect("should skip shell when inherited");
    assert!(resolved.is_empty());
    assert!(!sentinel.exists(), "shell must not run when nothing is missing");

    // Case 2: Data override WITHOUT matching config override disables ambient lookup completely.
    let ambient = AmbientConfigEnv {
        polytoken_config_path: Some(config_dir.to_string_lossy().into_owned()),
        polytoken_data_dir: None,
        polytoken_data_path: None,
        xdg_config_home: Some(tmp.path().to_string_lossy().into_owned()),
        home: Some(tmp.path().as_os_str().to_os_string()),
    };
    let resolved_isolated = pt_fleet::resolve_missing_polytoken_child_env(
        None,
        Some(&data_dir),
        &ShellEnvOptions {
            shell_override: Some(fake_zsh),
            helper_bin_override: Some(probe_bin()),
            ambient_env_override: Some(ambient),
            inherited_env_override: Some(BTreeMap::new()),
            ..ShellEnvOptions::default()
        },
    )
    .await
    .expect("isolated data override without config override must skip ambient lookup");
    assert!(resolved_isolated.is_empty());
    assert!(
        !sentinel.exists(),
        "shell must not run when data override disables ambient lookup"
    );
}

#[tokio::test]
async fn missing_required_names_fail_with_safe_redacted_remediation_across_all_three_paths() {
    let tmp = TempDir::new("missing-redaction");
    let data_dir = tmp.path().join("data");
    let config_dir = tmp.path().join("config");
    let project_dir = tmp.path().join("project");
    let export_dir = tmp.path().join("exports");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&config_dir).unwrap();
    std::fs::create_dir_all(&project_dir).unwrap();

    std::fs::write(
        config_dir.join("config.yaml"),
        r#"
providers:
  p1:
    note: "CONFIG_FRAGMENT_SECRET_MARKER"
    auth:
      key: ${PRESENT_SECRET}
  p2:
    auth:
      key: ${MISSING_REQUIRED_ALPHA}
  p3:
    auth:
      key: $MISSING_REQUIRED_BETA
"#,
    )
    .unwrap();

    let fake_zsh = tmp.path().join("shells/zsh");
    write_executable(
        &fake_zsh,
        r#"#!/bin/sh
echo "SHELL_STDOUT_BANNER_SHOULD_NEVER_LEAK"
echo "SHELL_STDERR_BANNER_SHOULD_NEVER_LEAK" >&2
export PRESENT_SECRET="super-secret-value-do-not-leak"
exec /bin/sh -c "$4" "$5" "$6" "$7" "$8" "$9"
"#,
    );

    let record_file = tmp.path().join("never-called.jsonl");
    let fake_polytoken = tmp.path().join("bin/polytoken");
    write_recording_polytoken(
        &fake_polytoken,
        &record_file,
        1,
        &tmp.path().join("unused-cred.json"),
    );

    let provider = LocalHostProvider::new(&data_dir, &fake_polytoken)
        .with_data_dir_override(true)
        .with_config_dir_override(Some(config_dir))
        .with_shell_env_options(ShellEnvOptions {
            shell_override: Some(fake_zsh),
            helper_bin_override: Some(probe_bin()),
            inherited_env_override: Some(BTreeMap::new()),
            ..ShellEnvOptions::default()
        });

    let err_new = provider
        .create_session(&project_dir, None, None, None, None)
        .await
        .expect_err("create_session must fail on missing required env");
    let err_continue = provider
        .resume_session("sess-1")
        .await
        .expect_err("resume_session must fail on missing required env");
    let err_export = provider
        .export_session("sess-1", &export_dir, ExportSessionFormat::Html)
        .await
        .expect_err("export_session must fail on missing required env");

    assert!(
        !record_file.exists(),
        "polytoken child must not be spawned when required env vars are missing"
    );

    for err in [err_new, err_continue, err_export] {
        match &err {
            FleetError::MissingConfigEnv {
                missing,
                remediation,
            } => {
                assert_eq!(
                    missing,
                    &vec![
                        "MISSING_REQUIRED_ALPHA".to_string(),
                        "MISSING_REQUIRED_BETA".to_string(),
                    ]
                );
                assert!(!remediation.is_empty());
            }
            other => panic!("expected MissingConfigEnv, got {other:?}"),
        }
        let text = err.to_string();
        assert!(text.contains("MISSING_REQUIRED_ALPHA"));
        assert!(text.contains("MISSING_REQUIRED_BETA"));
        assert!(!text.contains("super-secret-value-do-not-leak"));
        assert!(!text.contains("CONFIG_FRAGMENT_SECRET_MARKER"));
        assert!(!text.contains("SHELL_STDOUT_BANNER_SHOULD_NEVER_LEAK"));
        assert!(!text.contains("SHELL_STDERR_BANNER_SHOULD_NEVER_LEAK"));
    }
}

#[tokio::test]
async fn timeout_kills_stalled_shell_and_returns_redacted_error() {
    let tmp = TempDir::new("timeout");
    let config_dir = tmp.path().join("config");
    std::fs::create_dir_all(&config_dir).unwrap();
    std::fs::write(
        config_dir.join("config.yaml"),
        "providers:\n  p:\n    auth:\n      key: ${SLOW_KEY}\n",
    )
    .unwrap();

    let fake_zsh = tmp.path().join("shells/zsh");
    write_executable(
        &fake_zsh,
        r#"#!/bin/sh
echo "SENSITIVE_PARTIAL_OUTPUT_BEFORE_HANG"
sleep 30 &
sleep 30
"#,
    );

    let start = Instant::now();
    let err = pt_fleet::resolve_missing_polytoken_child_env(
        Some(&config_dir),
        None,
        &ShellEnvOptions {
            shell_override: Some(fake_zsh),
            helper_bin_override: Some(probe_bin()),
            timeout: Duration::from_millis(200),
            inherited_env_override: Some(BTreeMap::new()),
            ..ShellEnvOptions::default()
        },
    )
    .await
    .expect_err("stalled shell must time out");

    let elapsed = start.elapsed();
    assert!(
        elapsed < Duration::from_secs(3),
        "timeout took too long: {elapsed:?}"
    );
    let msg = err.to_string();
    assert!(msg.contains("timed out"), "unexpected error: {msg}");
    assert!(msg.contains("SLOW_KEY"));
    assert!(!msg.contains("SENSITIVE_PARTIAL_OUTPUT_BEFORE_HANG"));
}

#[tokio::test]
async fn oversized_shell_output_is_rejected_and_redacted() {
    let tmp = TempDir::new("oversized");
    let config_dir = tmp.path().join("config");
    std::fs::create_dir_all(&config_dir).unwrap();
    std::fs::write(
        config_dir.join("config.yaml"),
        "providers:\n  p:\n    auth:\n      key: ${BIG_OUTPUT_KEY}\n",
    )
    .unwrap();

    let fake_zsh = tmp.path().join("shells/zsh");
    write_executable(
        &fake_zsh,
        r#"#!/bin/sh
i=0
while [ "$i" -lt 200 ]; do
    echo "SECRET_OVERSIZED_CHUNK_0123456789abcdefghijklmnopqrstuvwxyz"
    i=$((i + 1))
done
"#,
    );

    let err = pt_fleet::resolve_missing_polytoken_child_env(
        Some(&config_dir),
        None,
        &ShellEnvOptions {
            shell_override: Some(fake_zsh),
            helper_bin_override: Some(probe_bin()),
            max_output_bytes: 1024,
            inherited_env_override: Some(BTreeMap::new()),
            ..ShellEnvOptions::default()
        },
    )
    .await
    .expect_err("oversized shell output must fail");

    let msg = err.to_string();
    assert!(msg.contains("exceeded"), "unexpected error: {msg}");
    assert!(msg.contains("BIG_OUTPUT_KEY"));
    assert!(!msg.contains("SECRET_OVERSIZED_CHUNK"));
}

#[tokio::test]
async fn missing_and_unsupported_shells_explain_cleanly_without_exposing_values() {
    let tmp = TempDir::new("bad-shells");
    let config_dir = tmp.path().join("config");
    std::fs::create_dir_all(&config_dir).unwrap();
    std::fs::write(
        config_dir.join("config.yaml"),
        "providers:\n  p:\n    auth:\n      key: ${NEEDED_KEY}\n",
    )
    .unwrap();

    // Missing shell
    let missing_err = pt_fleet::resolve_missing_polytoken_child_env(
        Some(&config_dir),
        None,
        &ShellEnvOptions {
            shell_override: Some(tmp.path().join("does-not-exist/zsh")),
            helper_bin_override: Some(probe_bin()),
            inherited_env_override: Some(BTreeMap::new()),
            ..ShellEnvOptions::default()
        },
    )
    .await
    .expect_err("missing shell must fail");
    let missing_msg = missing_err.to_string();
    assert!(missing_msg.contains("does not exist"), "got: {missing_msg}");
    assert!(missing_msg.contains("NEEDED_KEY"));

    // Unsupported shell (csh)
    let fake_csh = tmp.path().join("shells/csh");
    write_executable(&fake_csh, "#!/bin/sh\nexit 0\n");
    let unsupported_err = pt_fleet::resolve_missing_polytoken_child_env(
        Some(&config_dir),
        None,
        &ShellEnvOptions {
            shell_override: Some(fake_csh),
            helper_bin_override: Some(probe_bin()),
            inherited_env_override: Some(BTreeMap::new()),
            ..ShellEnvOptions::default()
        },
    )
    .await
    .expect_err("unsupported shell must fail");
    let unsupported_msg = unsupported_err.to_string();
    assert!(
        unsupported_msg.contains("not supported"),
        "got: {unsupported_msg}"
    );
    assert!(unsupported_msg.contains("csh"));
    assert!(unsupported_msg.contains("zsh, fish, bash, sh"));
    assert!(unsupported_msg.contains("NEEDED_KEY"));
}

#[tokio::test]
async fn bash_fallback_and_ambient_data_dir_override_isolation() {
    let tmp = TempDir::new("bash-and-data-override");
    let config_dir = tmp.path().join("xdg/polytoken");
    std::fs::create_dir_all(&config_dir).unwrap();
    std::fs::write(
        config_dir.join("config.yaml"),
        "providers:\n  p:\n    auth:\n      key: ${BASH_KEY}\n",
    )
    .unwrap();

    let sentinel = tmp.path().join("bash-called");
    let fake_bash = tmp.path().join("shells/bash");
    write_executable(
        &fake_bash,
        &format!(
            r#"#!/bin/sh
touch "{sentinel}"
export BASH_KEY="bash-secret-77"
exec /bin/sh -c "$4" "$5" "$6" "$7"
"#,
            sentinel = sentinel.display()
        ),
    );

    // Ambient POLYTOKEN_DATA_DIR without POLYTOKEN_CONFIG_PATH disables ambient XDG lookup.
    let isolated_env = AmbientConfigEnv {
        polytoken_config_path: None,
        polytoken_data_dir: Some(tmp.path().join("alt-data").to_string_lossy().into_owned()),
        polytoken_data_path: None,
        xdg_config_home: Some(tmp.path().join("xdg").to_string_lossy().into_owned()),
        home: Some(tmp.path().as_os_str().to_os_string()),
    };
    let skipped = pt_fleet::resolve_missing_polytoken_child_env(
        None,
        None,
        &ShellEnvOptions {
            shell_override: Some(fake_bash.clone()),
            helper_bin_override: Some(probe_bin()),
            ambient_env_override: Some(isolated_env),
            inherited_env_override: Some(BTreeMap::new()),
            ..ShellEnvOptions::default()
        },
    )
    .await
    .expect("POLYTOKEN_DATA_DIR without config override should disable ambient lookup");
    assert!(skipped.is_empty());
    assert!(!sentinel.exists(), "bash must not be invoked when isolated");

    // Normal ambient XDG_CONFIG_HOME lookup invokes bash fallback and hydrates BASH_KEY.
    let normal_env = AmbientConfigEnv {
        polytoken_config_path: None,
        polytoken_data_dir: None,
        polytoken_data_path: None,
        xdg_config_home: Some(tmp.path().join("xdg").to_string_lossy().into_owned()),
        home: Some(tmp.path().as_os_str().to_os_string()),
    };
    let hydrated = pt_fleet::resolve_missing_polytoken_child_env(
        None,
        None,
        &ShellEnvOptions {
            shell_override: Some(fake_bash),
            helper_bin_override: Some(probe_bin()),
            ambient_env_override: Some(normal_env),
            inherited_env_override: Some(BTreeMap::new()),
            ..ShellEnvOptions::default()
        },
    )
    .await
    .expect("bash fallback should hydrate BASH_KEY");
    assert!(sentinel.exists());
    assert_eq!(
        hydrated.get("BASH_KEY").map(String::as_str),
        Some("bash-secret-77")
    );
}

#[tokio::test]
async fn data_only_isolation_strips_inherited_config_path_from_spawned_child() {
    let tmp = TempDir::new("strip-config-path");
    let data_dir = tmp.path().join("data");
    let export_dir = tmp.path().join("exports");
    std::fs::create_dir_all(&data_dir).unwrap();

    let record_file = tmp.path().join("recorded-isolated.jsonl");
    let fake_polytoken = tmp.path().join("bin/polytoken");
    write_recording_polytoken(
        &fake_polytoken,
        &record_file,
        1,
        &tmp.path().join("unused-cred.json"),
    );

    // Spawn with data_dir_override = true and config_dir_override = None.
    let provider = LocalHostProvider::new(&data_dir, &fake_polytoken)
        .with_data_dir_override(true)
        .with_shell_env_options(ShellEnvOptions {
            ambient_env_override: Some(AmbientConfigEnv {
                polytoken_config_path: Some("/ambient/operator/config".into()),
                ..AmbientConfigEnv::default()
            }),
            ..ShellEnvOptions::default()
        });

    let exported = provider
        .export_session("sess-iso-1", &export_dir, ExportSessionFormat::Html)
        .await
        .expect("isolated export-session should succeed");
    assert!(exported.is_file());

    let invocations = read_recorded_invocations(&record_file);
    assert_eq!(invocations.len(), 1);
    let env = invocations[0]["env"].as_object().expect("env object");
    assert!(
        !env.contains_key("POLYTOKEN_CONFIG_PATH"),
        "data-only isolated child must not inherit POLYTOKEN_CONFIG_PATH"
    );
    assert_eq!(
        env.get("POLYTOKEN_DATA_PATH").and_then(|v| v.as_str()),
        Some(data_dir.to_string_lossy().as_ref())
    );
}

#[tokio::test]
async fn cancelling_probe_future_kills_login_shell_process_group() {
    let tmp = TempDir::new("cancel-cleanup");
    let config_dir = tmp.path().join("config");
    std::fs::create_dir_all(&config_dir).unwrap();
    std::fs::write(
        config_dir.join("config.yaml"),
        "providers:\n  p:\n    auth:\n      key: ${CANCEL_KEY}\n",
    )
    .unwrap();

    let pid_file = tmp.path().join("grandchild.pid");
    let fake_zsh = tmp.path().join("shells/zsh");
    write_executable(
        &fake_zsh,
        &format!(
            r#"#!/bin/sh
sleep 30 &
echo "$!" > "{pid_file}"
wait
"#,
            pid_file = pid_file.display()
        ),
    );

    let cfg = config_dir.clone();
    let handle = tokio::spawn(async move {
        let _ = pt_fleet::resolve_missing_polytoken_child_env(
            Some(&cfg),
            None,
            &ShellEnvOptions {
                shell_override: Some(fake_zsh),
                helper_bin_override: Some(probe_bin()),
                timeout: Duration::from_secs(10),
                inherited_env_override: Some(BTreeMap::new()),
                ..ShellEnvOptions::default()
            },
        )
        .await;
    });

    // Wait until the fake shell writes its grandchild PID.
    let deadline = Instant::now() + Duration::from_secs(3);
    let grandchild_pid: i32 = loop {
        if let Ok(raw) = std::fs::read_to_string(&pid_file) {
            if let Ok(pid) = raw.trim().parse::<i32>() {
                break pid;
            }
        }
        assert!(Instant::now() < deadline, "grandchild pid was never written");
        tokio::time::sleep(Duration::from_millis(25)).await;
    };

    // Cancel the probe future while the shell is still running.
    handle.abort();
    let _ = handle.await;

    // Verify the grandchild process in the shell's process group is terminated promptly.
    let kill_deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let alive = unsafe { libc::kill(grandchild_pid, 0) == 0 };
        if !alive {
            break;
        }
        assert!(
            Instant::now() < kill_deadline,
            "grandchild pid {grandchild_pid} survived probe cancellation"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use pt_bridge::{BridgeEvent, SessionReloadPhase, UnknownWireReason};
use pt_client::{
    reload_status_from_error, reload_status_from_response, sanitize_reload_text, start_subscription,
    ClientError, DaemonClient, SessionMetadata, SessionSubscriberConfig, ZeroizingToken,
    LABEL_NEEDS_ATTENTION, LABEL_WAITING_FOR_IDLE,
};
use pt_sim::{SimConfig, SimDaemon, SimReloadBehavior, SimReloadOutcome};
use serde_json::json;

fn test_metadata(session_id: &str) -> SessionMetadata {
    SessionMetadata::local(session_id, "/tmp/polytome-test")
}

#[tokio::test]
async fn reload_immediate_success_parses_polytoken_contract() {
    let sim = SimDaemon::start(SimConfig::default())
        .await
        .expect("start sim");
    sim.controller().set_reload_behavior(SimReloadBehavior::ImmediateOutcome(SimReloadOutcome {
        facets_changed: true,
        hooks_changed: false,
        permissions_changed: true,
        context_files_reloaded: true,
        plugins_changed: true,
        resulting_cursor: Some("42".to_string()),
        target_revision: Some("42".to_string()),
        ..SimReloadOutcome::default()
    }));

    let client = DaemonClient::new(
        sim.base_url(),
        ZeroizingToken::new(sim.token().to_string()),
    );
    let fetched = client.reload_daemon().await.expect("reload succeeds");
    assert!(fetched.diagnostics.is_empty());
    assert!(!fetched.value.queued);
    assert!(fetched.value.facets_changed);
    assert!(!fetched.value.hooks_changed);
    assert!(fetched.value.permissions_changed);
    assert!(fetched.value.context_files_reloaded);
    assert!(fetched.value.plugins_changed);
    assert!(!fetched.value.plugins_deferred);
    assert!(fetched.value.failed.is_empty());
    assert_eq!(fetched.value.resulting_cursor.as_deref(), Some("42"));
    assert_eq!(fetched.value.target_revision.as_deref(), Some("42"));
    assert!(reload_status_from_response(&fetched.value, &[]).is_none());

    sim.shutdown().await;
}

#[tokio::test]
async fn reload_rejects_missing_required_fields_and_legacy_reloaded_true() {
    let sim = SimDaemon::start(SimConfig::default())
        .await
        .expect("start sim");
    let client = DaemonClient::new(
        sim.base_url(),
        ZeroizingToken::new(sim.token().to_string()),
    );

    for body in [json!({}), json!({ "reloaded": true })] {
        sim.controller().set_reload_behavior(SimReloadBehavior::RawBody { status: 200, body });
        let err = client
            .reload_daemon()
            .await
            .expect_err("missing required Polytoken fields must not succeed");
        assert!(
            matches!(err, ClientError::Decode(_)),
            "expected Decode error, got {err:?}"
        );
        let status = reload_status_from_error(&err);
        assert_eq!(status.phase, SessionReloadPhase::NeedsAttention);
        assert_eq!(status.label, LABEL_NEEDS_ATTENTION);
        assert!(status.can_retry);
    }

    sim.shutdown().await;
}

#[tokio::test]
async fn reload_preserves_partial_failure_deferred_and_redacts_secrets() {
    let sim = SimDaemon::start(SimConfig::default())
        .await
        .expect("start sim");
    sim.controller().set_reload_behavior(SimReloadBehavior::ImmediateOutcome(SimReloadOutcome {
        facets_changed: true,
        plugins_deferred: true,
        failed: vec!["providers".to_string(), "mcp".to_string()],
        failed_details: vec![
            "provider openai failed: Bearer super-secret-token-12345 api_key=sk-secretvalue999999\nraw_yaml_secret: topsecret".to_string(),
            "connect https://alice:hunter2@proxy.example.com/v1 failed".to_string(),
        ],
        ..SimReloadOutcome::default()
    }));

    let client = DaemonClient::new(
        sim.base_url(),
        ZeroizingToken::new(sim.token().to_string()),
    );
    let fetched = client.reload_daemon().await.expect("parses partial reload");
    assert!(fetched.diagnostics.is_empty());
    assert!(fetched.value.plugins_deferred);
    assert_eq!(fetched.value.failed, vec!["providers", "mcp"]);
    for detail in &fetched.value.failed_details {
        assert!(!detail.contains("super-secret-token-12345"), "leaked bearer: {detail}");
        assert!(!detail.contains("sk-secretvalue999999"), "leaked api key: {detail}");
        assert!(!detail.contains("topsecret"), "leaked multiline config: {detail}");
        assert!(!detail.contains("hunter2"), "leaked url password: {detail}");
    }

    let status = reload_status_from_response(&fetched.value, &[])
        .expect("partial/deferred reload must surface needs_attention");
    assert_eq!(status.phase, SessionReloadPhase::NeedsAttention);
    assert_eq!(status.label, LABEL_NEEDS_ATTENTION);
    assert!(status.deferred);
    assert!(status.can_retry);
    assert_eq!(status.failed, vec!["providers", "mcp"]);
    assert_eq!(status.failed_details.len(), 2);

    sim.shutdown().await;
}

#[tokio::test]
async fn reload_unknown_fields_emits_redacted_diagnostic_and_needs_attention() {
    let sim = SimDaemon::start(SimConfig::default())
        .await
        .expect("start sim");
    let mut extra = BTreeMap::new();
    extra.insert(
        "future_secret_blob".to_string(),
        json!("sk-supersecret999999"),
    );
    sim.controller().set_reload_behavior(SimReloadBehavior::ImmediateOutcome(SimReloadOutcome {
        extra_fields: extra,
        ..SimReloadOutcome::default()
    }));

    let client = DaemonClient::new(
        sim.base_url(),
        ZeroizingToken::new(sim.token().to_string()),
    );
    let fetched = client.reload_daemon().await.expect("parses with diagnostic");
    assert_eq!(fetched.value.unknown_fields, vec!["future_secret_blob"]);
    assert_eq!(fetched.diagnostics.len(), 1);
    let diag = &fetched.diagnostics[0];
    assert_eq!(diag.reason, UnknownWireReason::UnhandledFields);
    assert_eq!(diag.unhandled_field_paths, vec!["future_secret_blob"]);
    assert!(
        !diag.raw_json.contains("sk-supersecret999999"),
        "diagnostic raw_json must redact unknown field values: {}",
        diag.raw_json
    );
    assert!(diag.raw_json.contains("<redacted>"));

    let status = reload_status_from_response(&fetched.value, &[])
        .expect("unknown fields must surface needs_attention");
    assert_eq!(status.phase, SessionReloadPhase::NeedsAttention);
    assert_eq!(status.unknown_fields, vec!["future_secret_blob"]);
    assert!(status.can_retry);

    sim.shutdown().await;
}

#[tokio::test]
async fn reload_queued_then_delayed_completed_via_sse_subscriber() {
    let sim = SimDaemon::start(SimConfig::default())
        .await
        .expect("start sim");
    sim.controller().set_reload_behavior(SimReloadBehavior::Queued {
        delay_ms: None,
        completion: SimReloadOutcome {
            facets_changed: true,
            ..SimReloadOutcome::default()
        },
        queued_extra_fields: BTreeMap::new(),
    });

    let client = Arc::new(DaemonClient::new(
        sim.base_url(),
        ZeroizingToken::new(sim.token().to_string()),
    ));
    let mut sub = start_subscription(
        client.clone(),
        test_metadata(sim.session_id()),
        SessionSubscriberConfig::default(),
    )
    .await
    .expect("subscribe");
    let _ = sub.drain_events();

    let fetched = client.reload_daemon().await.expect("queued reload");
    assert!(fetched.value.queued);

    // Wait for reload_queued SSE -> WaitingForIdle
    let queued_header = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Some(BridgeEvent::SessionHeaderUpdated { header, .. }) = sub.next_event().await {
                if header.reload_status.is_some() {
                    return header;
                }
            }
        }
    })
    .await
    .expect("received waiting_for_idle header");
    let st = queued_header.reload_status.expect("waiting status");
    assert_eq!(st.phase, SessionReloadPhase::WaitingForIdle);
    assert_eq!(st.label, LABEL_WAITING_FOR_IDLE);

    // Now complete the queued reload on the simulator
    assert!(sim.controller().complete_queued_reload());

    let completed_header = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Some(BridgeEvent::SessionHeaderUpdated { header, .. }) = sub.next_event().await {
                if header.reload_status.is_none() {
                    return header;
                }
            }
        }
    })
    .await
    .expect("received cleared header on confirmed completion");
    assert!(completed_header.reload_status.is_none());

    sub.shutdown().await;
    sim.shutdown().await;
}

#[tokio::test]
async fn reload_sse_unknown_fields_and_invalid_response_are_redacted_errors() {
    let sim = SimDaemon::start(SimConfig::default())
        .await
        .expect("start sim");
    let client = Arc::new(DaemonClient::new(
        sim.base_url(),
        ZeroizingToken::new(sim.token().to_string()),
    ));
    let mut sub = start_subscription(
        client.clone(),
        test_metadata(sim.session_id()),
        SessionSubscriberConfig::default(),
    )
    .await
    .expect("subscribe");
    let _ = sub.drain_events();

    // 1. reload_queued with unknown field containing secret
    let mut extra = BTreeMap::new();
    extra.insert("secret_hint".to_string(), json!("ghp_secretvalue123456"));
    sim.controller().emit_reload_queued(extra);

    let mut saw_diag = false;
    let mut saw_attention = false;
    tokio::time::timeout(Duration::from_secs(2), async {
        while !(saw_diag && saw_attention) {
            match sub.next_event().await {
                Some(BridgeEvent::SessionUnknownWire { diagnostic, .. }) => {
                    assert!(!diagnostic.raw_json.contains("ghp_secretvalue123456"));
                    assert!(diagnostic.unhandled_field_paths.contains(&"secret_hint".to_string()));
                    saw_diag = true;
                }
                Some(BridgeEvent::SessionHeaderUpdated { header, .. }) => {
                    if let Some(st) = header.reload_status {
                        if st.phase == SessionReloadPhase::NeedsAttention {
                            assert_eq!(st.unknown_fields, vec!["secret_hint"]);
                            saw_attention = true;
                        }
                    }
                }
                _ => {}
            }
        }
    })
    .await
    .expect("received redacted unknown diagnostic + needs_attention for reload_queued");

    // 2. reload_completed with missing required fields
    sim.controller().emit_reload_completed(SimReloadOutcome {
        raw_completed_response: Some(json!({
            "reloaded": true,
            "leaked_token": "Bearer verysecret999"
        })),
        ..SimReloadOutcome::default()
    });

    let mut saw_decode_diag = false;
    tokio::time::timeout(Duration::from_secs(2), async {
        while !saw_decode_diag {
            if let Some(BridgeEvent::SessionUnknownWire { diagnostic, .. }) = sub.next_event().await
            {
                assert_eq!(diagnostic.reason, UnknownWireReason::DecodeError);
                assert!(!diagnostic.raw_json.contains("verysecret999"));
                saw_decode_diag = true;
            }
        }
    })
    .await
    .expect("received redacted decode error diagnostic for invalid reload_completed");

    sub.shutdown().await;
    sim.shutdown().await;
}

#[tokio::test]
async fn reload_http_409_conflicts_map_truthfully() {
    let sim = SimDaemon::start(SimConfig::default())
        .await
        .expect("start sim");
    let client = DaemonClient::new(
        sim.base_url(),
        ZeroizingToken::new(sim.token().to_string()),
    );

    sim.controller().set_reload_behavior(SimReloadBehavior::HttpError {
        status: 409,
        code: "reload_already_queued".to_string(),
        message: "already queued".to_string(),
    });
    let err = client.reload_daemon().await.expect_err("409 conflict");
    let status = reload_status_from_error(&err);
    assert_eq!(status.phase, SessionReloadPhase::WaitingForIdle);
    assert_eq!(status.label, LABEL_WAITING_FOR_IDLE);

    sim.controller().set_reload_behavior(SimReloadBehavior::HttpError {
        status: 409,
        code: "reload_blocked_queued_input".to_string(),
        message: "blocked by queued input".to_string(),
    });
    let err = client.reload_daemon().await.expect_err("409 blocked");
    let status = reload_status_from_error(&err);
    assert_eq!(status.phase, SessionReloadPhase::NeedsAttention);
    assert!(status.can_retry);

    assert_eq!(
        sanitize_reload_text("api_key: sk-1234567890abcdef"),
        "api_key: <redacted>"
    );

    sim.shutdown().await;
}

#[tokio::test]
async fn reload_queued_with_auto_delay_emits_reload_completed() {
    let sim = SimDaemon::start(SimConfig::default())
        .await
        .expect("start sim");
    sim.controller().set_reload_behavior(SimReloadBehavior::Queued {
        delay_ms: Some(30),
        completion: SimReloadOutcome {
            plugins_changed: true,
            ..SimReloadOutcome::default()
        },
        queued_extra_fields: BTreeMap::new(),
    });

    let client = Arc::new(DaemonClient::new(
        sim.base_url(),
        ZeroizingToken::new(sim.token().to_string()),
    ));
    let mut sub = start_subscription(
        client.clone(),
        test_metadata(sim.session_id()),
        SessionSubscriberConfig::default(),
    )
    .await
    .expect("subscribe");
    let _ = sub.drain_events();

    let fetched = client.reload_daemon().await.expect("queued reload");
    assert!(fetched.value.queued);

    let mut saw_waiting = false;
    let mut saw_cleared = false;
    tokio::time::timeout(Duration::from_secs(2), async {
        while !(saw_waiting && saw_cleared) {
            if let Some(BridgeEvent::SessionHeaderUpdated { header, .. }) = sub.next_event().await {
                if let Some(st) = header.reload_status {
                    if st.phase == SessionReloadPhase::WaitingForIdle {
                        saw_waiting = true;
                    }
                } else if saw_waiting {
                    saw_cleared = true;
                }
            }
        }
    })
    .await
    .expect("observed waiting_for_idle then delayed reload_completed clearing status");

    sub.shutdown().await;
    sim.shutdown().await;
}

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use pt_bridge::{
    BridgeEvent, SessionViewSnapshot, SnapshotReplaceReason, TranscriptItem, TranscriptTurn,
    TurnCompletionState, TurnContentOrderItem, WarmCacheStatus,
};
use pt_client::{
    start_subscription, ClientError, DaemonClient, SessionMetadata, SessionSubscriber,
    SessionSubscriberConfig, SessionSubscription, ZeroizingToken,
};
use pt_sim::{
    ScriptedInterrogative, ScriptedToolCall, ScriptedTurn, SimConfig, SimDaemon,
    SimDaemonHandle,
};
use pt_wire::{
    AskUserQuestionReply, BlockDeltaPayload, ContentBlockDeltaDaemonEvent, ContentBlockKind,
    ContentBlockStartDaemonEvent, ContentBlockStopDaemonEvent, DaemonEvent, HeartbeatSyncRecord,
    HistoryRewrittenSyncRecord, InterrogativeResponse, ResetRequiredSyncRecord, SyncRecordKindV1,
    TextDeltaPayload, TurnOutcomeV1DaemonEvent, UnitBlockKind,
};
use serde_json::json;
use tokio::time::Instant;

async fn start_sim(session_id: &str) -> SimDaemonHandle {
    SimDaemon::start(SimConfig::default().with_session_id(session_id))
        .await
        .expect("starts simulator")
}

fn client_for(handle: &SimDaemonHandle) -> Arc<DaemonClient> {
    Arc::new(DaemonClient::new(
        handle.base_url(),
        ZeroizingToken::new(handle.token()),
    ))
}

fn metadata_for(handle: &SimDaemonHandle) -> SessionMetadata {
    SessionMetadata::local(handle.session_id(), "/tmp/pt-client-test-project")
}

async fn start_sub(
    handle: &SimDaemonHandle,
    config: SessionSubscriberConfig,
) -> SessionSubscription {
    start_subscription(client_for(handle), metadata_for(handle), config)
        .await
        .expect("starts subscription")
}

fn find_turn<'a>(snapshot: &'a SessionViewSnapshot, prompt_id: &str) -> Option<&'a TranscriptTurn> {
    snapshot.transcript.iter().find_map(|item| match item {
        TranscriptItem::Turn(turn) if turn.prompt_id.as_deref() == Some(prompt_id) => Some(turn),
        _ => None,
    })
}

fn unknown_diagnostics(snapshot: &SessionViewSnapshot) -> Vec<pt_bridge::UnknownWireDiagnostic> {
    snapshot
        .transcript
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::UnknownWire { diagnostic } => Some(diagnostic.clone()),
            _ => None,
        })
        .collect()
}

async fn wait_for_snapshot<F>(sub: &SessionSubscription, mut predicate: F, label: &str)
where
    F: FnMut(&SessionViewSnapshot) -> bool,
{
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        if predicate(&sub.snapshot()) {
            return;
        }
        if Instant::now() >= deadline {
            panic!(
                "timed out waiting for snapshot condition: {label}\nSNAPSHOT={:#?}",
                sub.snapshot()
            );
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn wait_for_events<F>(
    sub: &mut SessionSubscription,
    collected: &mut Vec<BridgeEvent>,
    mut predicate: F,
    label: &str,
) where
    F: FnMut(&[BridgeEvent]) -> bool,
{
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        collected.extend(sub.drain_events());
        if predicate(collected) {
            return;
        }
        if Instant::now() >= deadline {
            panic!("timed out waiting for event condition: {label}");
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn wait_for_summary<F>(sub: &SessionSubscription, mut predicate: F, label: &str)
where
    F: FnMut(&pt_bridge::SessionSummary) -> bool,
{
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        if predicate(&sub.summary()) {
            return;
        }
        if Instant::now() >= deadline {
            panic!("timed out waiting for summary condition: {label}");
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn dual_stream_subscription_groups_activity_and_collapses_only_on_turn_outcome() {
    let handle = start_sim("0simclient1").await;
    let mut sub = start_sub(&handle, SessionSubscriberConfig::default()).await;

    let mut collected = sub.drain_events();
    assert!(collected.iter().any(|event| matches!(
        event,
        BridgeEvent::SessionSnapshotReplaced {
            reason: SnapshotReplaceReason::Initial,
            ..
        }
    )));

    let controller = handle.controller();
    let run = controller.run_scripted_turn(
        ScriptedTurn::default()
            .with_prose_chunks(vec!["Working".to_string(), " on it.".to_string()])
            .with_tool_call(ScriptedToolCall::new(
                "shell_exec",
                json!({"command": "echo hi"}),
                "hi\n",
            ))
            .without_turn_outcome()
            .leave_open(),
    );
    let prompt_id = run.prompt_id.clone();

    wait_for_snapshot(
        &sub,
        |snapshot| {
            find_turn(snapshot, &prompt_id)
                .map(|turn| {
                    !turn.activity_groups.is_empty()
                        && turn.pre_answer_prose.join("") == "Working on it."
                        && matches!(turn.completion, TurnCompletionState::InProgress { .. })
                })
                .unwrap_or(false)
        },
        "uncollapsed streaming turn",
    )
    .await;

    // Ensure the incremental history fetch has landed so the later manual prose
    // block cannot be overwritten by an AssistantMessage rebuild.
    let history_deadline = Instant::now() + Duration::from_secs(8);
    while sub.subscriber().known_history_count() < 2 {
        assert!(Instant::now() < history_deadline, "history delta did not arrive");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let snapshot = sub.snapshot();
    let turn = find_turn(&snapshot, &prompt_id).expect("turn present");
    assert!(matches!(turn.completion, TurnCompletionState::InProgress { .. }));
    assert_eq!(turn.pre_answer_prose, vec!["Working on it.".to_string()]);
    assert_eq!(turn.final_answer_markdown, None);
    assert_eq!(turn.activity_groups.len(), 1);
    let group = &turn.activity_groups[0];
    assert_eq!(group.kind, pt_bridge::ActivityRowKind::Shell);
    assert_eq!(group.label, "echo hi");
    assert_eq!(group.items.len(), 1);
    assert_eq!(group.items[0].status, pt_bridge::ToolInvocationStatus::Ok);
    assert_eq!(group.items[0].output_text.as_deref(), Some("hi\n"));
    let order = turn.content_order.as_ref().expect("content order");
    assert_eq!(order.len(), 2);
    assert_eq!(order[0], TurnContentOrderItem::Prose { prose_index: 0 });
    assert_eq!(
        order[1],
        TurnContentOrderItem::ActivityGroup {
            group_id: group.group_id.clone()
        }
    );

    // Trailing prose after the tool group must not collapse the turn by itself.
    controller.emit_daemon_event(DaemonEvent::ContentBlockStart(
        ContentBlockStartDaemonEvent {
            block_index: 1,
            block_type: ContentBlockKind::Text(UnitBlockKind::default()),
            prompt_id: prompt_id.clone(),
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        },
    ));
    controller.emit_daemon_event(DaemonEvent::ContentBlockDelta(
        ContentBlockDeltaDaemonEvent {
            block_index: 1,
            delta: BlockDeltaPayload::Text(TextDeltaPayload {
                text: "Done.".to_string(),
                unknown_fields: BTreeMap::new(),
            }),
            prompt_id: prompt_id.clone(),
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        },
    ));
    controller.emit_daemon_event(DaemonEvent::ContentBlockStop(
        ContentBlockStopDaemonEvent {
            block_index: 1,
            prompt_id: prompt_id.clone(),
            subagent_handle: None,
            unknown_fields: BTreeMap::new(),
        },
    ));

    wait_for_snapshot(
        &sub,
        |snapshot| {
            find_turn(snapshot, &prompt_id)
                .map(|turn| turn.pre_answer_prose.len() == 2)
                .unwrap_or(false)
        },
        "trailing prose block",
    )
    .await;
    let turn = find_turn(&sub.snapshot(), &prompt_id).expect("turn present").clone();
    assert!(matches!(turn.completion, TurnCompletionState::InProgress { .. }));
    assert_eq!(turn.final_answer_markdown, None);

    controller.emit_daemon_event(DaemonEvent::TurnOutcomeV1(TurnOutcomeV1DaemonEvent {
        ended_at: "2099-01-01T00:00:00Z".to_string(),
        outcome: "completed".to_string(),
        prompt_id: prompt_id.clone(),
        superseded_by: None,
        unknown_fields: BTreeMap::new(),
    }));

    wait_for_snapshot(
        &sub,
        |snapshot| {
            find_turn(snapshot, &prompt_id)
                .map(|turn| matches!(turn.completion, TurnCompletionState::CompletedCollapsed { .. }))
                .unwrap_or(false)
        },
        "collapsed turn after turn_outcome_v1",
    )
    .await;

    let snapshot = sub.snapshot();
    let turn = find_turn(&snapshot, &prompt_id).expect("turn present");
    assert_eq!(turn.final_answer_markdown.as_deref(), Some("Done."));
    assert_eq!(turn.pre_answer_prose, vec!["Working on it.".to_string()]);
    match &turn.completion {
        TurnCompletionState::CompletedCollapsed {
            duration_ms,
            superseded_by,
        } => {
            assert!(duration_ms.is_some());
            assert_eq!(superseded_by, &None);
        }
        other => panic!("unexpected completion: {other:?}"),
    }
    let order = turn.content_order.as_ref().expect("content order");
    assert_eq!(order.len(), 2);
    assert_eq!(order[0], TurnContentOrderItem::Prose { prose_index: 0 });
    assert!(matches!(
        order[1],
        TurnContentOrderItem::ActivityGroup { .. }
    ));

    wait_for_summary(
        &sub,
        |summary| matches!(summary.warm_cache, WarmCacheStatus::Warm { .. }),
        "completed turn marks cache warm",
    )
    .await;

    let _ = &mut collected;
    sub.shutdown().await;
    handle.shutdown().await;
}

#[tokio::test]
async fn turn_outcome_edge_cases_superseded_zero_prose_failed_and_cancelled() {
    let handle = start_sim("0simclient2").await;
    let mut sub = start_sub(&handle, SessionSubscriberConfig::default()).await;
    let _ = sub.drain_events();
    let controller = handle.controller();

    let superseded = controller.run_scripted_turn(
        ScriptedTurn::default()
            .with_prose("Partial answer")
            .with_superseded_by("newer-prompt"),
    );
    wait_for_snapshot(
        &sub,
        |snapshot| {
            find_turn(snapshot, &superseded.prompt_id)
                .map(|turn| {
                    matches!(
                        &turn.completion,
                        TurnCompletionState::CompletedCollapsed {
                            superseded_by: Some(reason),
                            ..
                        } if reason == "newer-prompt"
                    )
                })
                .unwrap_or(false)
        },
        "superseded turn",
    )
    .await;

    let zero = controller.run_scripted_turn(ScriptedTurn::default());
    wait_for_snapshot(
        &sub,
        |snapshot| {
            find_turn(snapshot, &zero.prompt_id)
                .map(|turn| {
                    matches!(
                        turn.completion,
                        TurnCompletionState::CompletedCollapsed { .. }
                    ) && turn.final_answer_markdown.is_none()
                        && turn.pre_answer_prose.is_empty()
                        && turn.activity_groups.is_empty()
                })
                .unwrap_or(false)
        },
        "zero prose turn",
    )
    .await;

    let failed = controller.run_scripted_turn(
        ScriptedTurn::default()
            .with_prose("Oops")
            .with_outcome("failed"),
    );
    wait_for_snapshot(
        &sub,
        |snapshot| {
            find_turn(snapshot, &failed.prompt_id)
                .map(|turn| {
                    matches!(turn.completion, TurnCompletionState::Failed { .. })
                        && turn.final_answer_markdown.is_none()
                        && turn.pre_answer_prose == vec!["Oops".to_string()]
                })
                .unwrap_or(false)
        },
        "failed turn remains uncollapsed",
    )
    .await;

    let cancelled = controller.run_scripted_turn(
        ScriptedTurn::default()
            .with_tool_call(ScriptedToolCall::new(
                "file_read",
                json!({"path": "/tmp/project/src/sync.rs"}),
                "contents",
            ))
            .with_outcome("cancelled"),
    );
    wait_for_snapshot(
        &sub,
        |snapshot| {
            find_turn(snapshot, &cancelled.prompt_id)
                .map(|turn| {
                    matches!(turn.completion, TurnCompletionState::Cancelled { .. })
                        && !turn.activity_groups.is_empty()
                        && turn.final_answer_markdown.is_none()
                })
                .unwrap_or(false)
        },
        "cancelled turn keeps activity legible",
    )
    .await;

    sub.shutdown().await;
    handle.shutdown().await;
}

#[tokio::test]
async fn cursor_too_old_410_triggers_resync_and_snapshot_replacement() {
    let handle = start_sim("0simclient3").await;
    let client = client_for(&handle);
    let subscriber = SessionSubscriber::new(client.clone(), metadata_for(&handle));

    let initial_events = subscriber
        .load_baseline(SnapshotReplaceReason::Initial)
        .await
        .expect("loads baseline");
    assert!(initial_events.iter().any(|event| matches!(
        event,
        BridgeEvent::SessionSnapshotReplaced {
            reason: SnapshotReplaceReason::Initial,
            ..
        }
    )));
    assert_eq!(subscriber.cursor(), "0");

    let controller = handle.controller();
    controller.emit_sync_record(SyncRecordKindV1::Heartbeat(HeartbeatSyncRecord {
        at: "2026-12-14T10:00:00Z".to_string(),
        unknown_fields: BTreeMap::new(),
    }));
    controller.expire_cursors_before("1");

    let error = client
        .open_sync_event_stream(&subscriber.cursor())
        .await
        .err()
        .expect("cursor expiry must fail the stream open");
    assert_eq!(
        error,
        ClientError::ResyncRequired {
            reason: "cursor_too_old".to_string()
        }
    );

    let resync_events = subscriber
        .resync_from_error(&error)
        .await
        .expect("resync succeeds")
        .expect("resync requested");
    assert!(resync_events.iter().any(|event| matches!(
        event,
        BridgeEvent::SessionSnapshotReplaced {
            reason: SnapshotReplaceReason::Resync,
            ..
        }
    )));
    assert_eq!(subscriber.cursor(), "1");

    handle.shutdown().await;
}

#[tokio::test]
async fn reset_required_and_history_rewritten_trigger_background_resync_events() {
    let handle = start_sim("0simclient4").await;
    let mut sub = start_sub(&handle, SessionSubscriberConfig::default()).await;
    let mut collected = sub.drain_events();
    let controller = handle.controller();

    controller.emit_sync_record(SyncRecordKindV1::ResetRequired(ResetRequiredSyncRecord {
        reason: "test_reset".to_string(),
        unknown_fields: BTreeMap::new(),
    }));
    wait_for_events(
        &mut sub,
        &mut collected,
        |events| {
            events.iter().any(|event| matches!(
                event,
                BridgeEvent::SessionSnapshotReplaced {
                    reason: SnapshotReplaceReason::Resync,
                    ..
                }
            ))
        },
        "resync snapshot replacement",
    )
    .await;

    let before = collected.len();
    controller.emit_sync_record(SyncRecordKindV1::HistoryRewritten(
        HistoryRewrittenSyncRecord {
            reason: "rewind".to_string(),
            unknown_fields: BTreeMap::new(),
        },
    ));
    wait_for_events(
        &mut sub,
        &mut collected,
        |events| {
            events[before..].iter().any(|event| matches!(
                event,
                BridgeEvent::SessionSnapshotReplaced {
                    reason: SnapshotReplaceReason::Rewind,
                    ..
                }
            ))
        },
        "rewind snapshot replacement",
    )
    .await;

    sub.shutdown().await;
    handle.shutdown().await;
}

#[tokio::test]
async fn warm_cache_turns_warm_on_cache_event_and_completed_turn_and_cools_on_pause() {
    let handle = start_sim("0simclient5").await;
    let mut sub = start_sub(&handle, SessionSubscriberConfig::default()).await;
    let _ = sub.drain_events();

    assert!(matches!(
        sub.summary().warm_cache,
        WarmCacheStatus::UnknownOrCold { .. }
    ));

    let controller = handle.controller();
    controller.emit_cache_warm_result("warm-model", "completed");
    wait_for_summary(
        &sub,
        |summary| {
            matches!(
                &summary.warm_cache,
                WarmCacheStatus::Warm {
                    cached_tokens: Some(1024),
                    model,
                    expires_at_ms,
                    last_refreshed_at_ms,
                } if model == "warm-model"
                    && *expires_at_ms - *last_refreshed_at_ms == 300_000
            )
        },
        "cache warm event",
    )
    .await;

    let summary = sub.summary();
    let refreshed = match summary.warm_cache {
        WarmCacheStatus::Warm {
            last_refreshed_at_ms,
            ..
        } => last_refreshed_at_ms,
        other => panic!("expected warm cache, got {other:?}"),
    };
    assert_eq!(
        sub.warm_cache_at(refreshed + 300_000),
        WarmCacheStatus::UnknownOrCold {
            pause_reason: Some("cache_ttl_expired".to_string()),
        }
    );

    controller.emit_cache_warming_paused("warm-model", "idle");
    wait_for_summary(
        &sub,
        |summary| {
            matches!(
                &summary.warm_cache,
                WarmCacheStatus::UnknownOrCold {
                    pause_reason: Some(reason)
                } if reason == "idle"
            )
        },
        "cache warming paused",
    )
    .await;

    let run = controller.run_scripted_turn(ScriptedTurn::default().with_prose("Finished"));
    let mut collected = Vec::new();
    wait_for_events(
        &mut sub,
        &mut collected,
        |events| {
            events.iter().any(|event| matches!(
                event,
                BridgeEvent::SessionTurnDelta { turn, .. }
                    if turn.prompt_id.as_deref() == Some(run.prompt_id.as_str())
                        && matches!(turn.completion, TurnCompletionState::CompletedCollapsed { .. })
            ))
        },
        "completed turn delta",
    )
    .await;
    wait_for_summary(
        &sub,
        |summary| matches!(summary.warm_cache, WarmCacheStatus::Warm { .. }),
        "completed turn refreshes warm cache",
    )
    .await;

    sub.shutdown().await;
    handle.shutdown().await;
}

#[tokio::test]
async fn unknown_variant_and_unhandled_fields_surface_in_transcript_and_events() {
    let handle = start_sim("0simclient6").await;
    let mut sub = start_sub(&handle, SessionSubscriberConfig::default()).await;
    let mut collected = sub.drain_events();
    let controller = handle.controller();

    controller.emit_raw_daemon_event_json(json!({
        "type": "future_telemetry_ping_v2",
        "latency_ns": 9900
    }));
    controller.emit_raw_daemon_event_json(json!({
        "type": "heartbeat",
        "timestamp": "2026-12-14T10:00:00Z",
        "extra_event_field": 1
    }));
    controller.emit_raw_sync_record_json(json!({
        "type": "future_sync_record_v9",
        "qubit_count": 64
    }));
    controller.emit_raw_sync_record_json(json!({
        "revision": "ignored",
        "lineage": "old",
        "emitted_at": "2026-12-14T10:00:01Z",
        "extra_envelope_field": true,
        "record": {
            "type": "heartbeat",
            "at": "2026-12-14T10:00:02Z",
            "extra_record_field": "yes"
        }
    }));

    wait_for_snapshot(
        &sub,
        |snapshot| {
            let diagnostics = unknown_diagnostics(snapshot);
            diagnostics.len() >= 4
                && diagnostics.iter().any(|diagnostic| {
                    diagnostic.reason == pt_bridge::UnknownWireReason::UnknownVariant
                        && diagnostic.wire_type.as_deref() == Some("future_telemetry_ping_v2")
                })
                && diagnostics.iter().any(|diagnostic| {
                    diagnostic.reason == pt_bridge::UnknownWireReason::UnhandledFields
                        && diagnostic
                            .unhandled_field_paths
                            .iter()
                            .any(|path| path == "event.extra_event_field")
                })
                && diagnostics.iter().any(|diagnostic| {
                    diagnostic.reason == pt_bridge::UnknownWireReason::UnknownVariant
                        && diagnostic.wire_type.as_deref() == Some("future_sync_record_v9")
                })
                && diagnostics.iter().any(|diagnostic| {
                    diagnostic.reason == pt_bridge::UnknownWireReason::UnhandledFields
                        && diagnostic
                            .unhandled_field_paths
                            .iter()
                            .any(|path| path == "event.record.extra_record_field")
                })
        },
        "unknown wire transcript items",
    )
    .await;

    wait_for_events(
        &mut sub,
        &mut collected,
        |events| {
            let unknown_events: Vec<_> = events
                .iter()
                .filter_map(|event| match event {
                    BridgeEvent::SessionUnknownWire { diagnostic, .. } => Some(diagnostic),
                    _ => None,
                })
                .collect();
            unknown_events.len() >= 4
                && unknown_events.iter().any(|diagnostic| {
                    diagnostic.wire_type.as_deref() == Some("future_telemetry_ping_v2")
                })
                && unknown_events.iter().any(|diagnostic| {
                    diagnostic
                        .unhandled_field_paths
                        .iter()
                        .any(|path| path == "event.extra_event_field")
                })
                && unknown_events.iter().any(|diagnostic| {
                    diagnostic.wire_type.as_deref() == Some("future_sync_record_v9")
                })
                && unknown_events.iter().any(|diagnostic| {
                    diagnostic
                        .unhandled_field_paths
                        .iter()
                        .any(|path| path == "event.record.extra_record_field")
                })
        },
        "SessionUnknownWire events",
    )
    .await;

    sub.shutdown().await;
    handle.shutdown().await;
}

#[tokio::test]
async fn correlated_prompt_retry_conflict_epoch_and_window_expiry() {
    let handle = start_sim("0simclient7").await;
    let client = client_for(&handle);
    let controller = handle.controller();

    let sync = client.get_sync().await.expect("sync");
    client.set_correlation_from_sync(&sync.value);
    assert!(client.next_operation_context().is_some());
    let window = sync.value.operation_window.clone().expect("operation window");
    let operation = uuid::Uuid::new_v4().to_string();
    let context = pt_wire::ClientOperationContextV1 {
        daemon_epoch: sync.value.daemon_epoch.clone(),
        window: window.token.clone(),
        operation: operation.clone(),
    };

    let first = client
        .prompt_with_operation("hello", Vec::new(), Some(context.clone()))
        .await
        .expect("first prompt accepted");
    let retry = client
        .prompt_with_operation("hello", Vec::new(), Some(context.clone()))
        .await
        .expect("retry returns stored response");
    assert_eq!(first.prompt_id, retry.prompt_id);
    assert_eq!(
        first
            .operation_result
            .as_ref()
            .map(|result| result.operation.as_str()),
        Some(operation.as_str())
    );

    let conflict = client
        .prompt_with_operation("different payload", Vec::new(), Some(context.clone()))
        .await
        .expect_err("payload conflict");
    assert!(matches!(
        &conflict,
        ClientError::OperationConflict { code, .. } if code == "operation_payload_conflict"
    ));

    let wrong_epoch = client
        .prompt_with_operation(
            "epoch test",
            Vec::new(),
            Some(pt_wire::ClientOperationContextV1 {
                daemon_epoch: "not-the-epoch".to_string(),
                window: window.token.clone(),
                operation: uuid::Uuid::new_v4().to_string(),
            }),
        )
        .await
        .expect_err("epoch mismatch");
    assert_eq!(
        wrong_epoch,
        ClientError::ResyncRequired {
            reason: "epoch_mismatch".to_string()
        }
    );

    controller.expire_operation_window();
    let expired = client
        .prompt_with_operation("expired", Vec::new(), Some(context))
        .await
        .expect_err("window expired");
    assert!(expired.is_operation_expired());
    match &expired {
        ClientError::OperationConflict {
            status, code, ..
        } => {
            assert_eq!(*status, 410);
            assert_eq!(code, "operation_expired");
        }
        other => panic!("unexpected error: {other:?}"),
    }

    // A fresh request automatically correlates after refreshing the snapshot.
    controller.rotate_operation_window();
    let refreshed = client.get_sync().await.expect("sync refreshed");
    client.set_correlation_from_sync(&refreshed.value);
    let auto = client
        .prompt("auto correlated", Vec::new())
        .await
        .expect("auto correlated prompt");
    assert!(auto.operation_result.is_some());

    handle.shutdown().await;
}

#[tokio::test]
async fn interrogative_projection_and_response_roundtrip() {
    let handle = start_sim("0simclient8").await;
    let client = client_for(&handle);
    let sync = client.get_sync().await.expect("sync");
    client.set_correlation_from_sync(&sync.value);
    let mut sub = start_sub(&handle, SessionSubscriberConfig::default()).await;
    let _ = sub.drain_events();
    let controller = handle.controller();

    controller.register_interrogative(
        ScriptedInterrogative::ask_user_question("Which architecture?").with_id("ask-1"),
    );
    controller.register_interrogative(
        ScriptedInterrogative::plan_handoff("plans/001.md", "Plan 1").with_id("plan-1"),
    );

    wait_for_snapshot(
        &sub,
        |snapshot| {
            snapshot.interrogatives.len() == 2
                && snapshot.interrogatives.iter().any(|interrogative| {
                    interrogative.id == "ask-1"
                        && interrogative.kind == pt_bridge::InterrogativeKindTag::AskUserQuestion
                        && interrogative
                            .payload
                            .get("questions")
                            .and_then(|questions| questions.as_array())
                            .map(|questions| questions.len() == 1)
                            .unwrap_or(false)
                })
                && snapshot.interrogatives.iter().any(|interrogative| {
                    interrogative.id == "plan-1"
                        && interrogative.payload.get("question").and_then(|value| value.as_str())
                            == Some("Hand off plan: Plan 1")
                        && interrogative.payload.get("text").and_then(|value| value.as_str())
                            == Some("Hand off plan: Plan 1")
                        && interrogative
                            .payload
                            .get("plan_text")
                            .and_then(|value| value.as_str())
                            .map(|text| text.contains("# Plan 1"))
                            .unwrap_or(false)
                })
        },
        "interrogatives projected with rich payload",
    )
    .await;

    let response = client
        .respond_interrogative(
            "ask-1",
            &InterrogativeResponse::AskUserQuestionAnswers {
                answers: vec![AskUserQuestionReply {
                    question_id: "q1".to_string(),
                    selected_option_ids: vec!["opt_a".to_string()],
                    free_text: None,
                }],
            },
        )
        .await
        .expect("response accepted");
    assert_eq!(response["status"], "resolved");
    assert_eq!(
        controller
            .last_interrogative_response()
            .map(|(id, _)| id)
            .as_deref(),
        Some("ask-1")
    );

    wait_for_snapshot(
        &sub,
        |snapshot| {
            snapshot.interrogatives.len() == 1
                && snapshot.interrogatives[0].id == "plan-1"
        },
        "resolved interrogative removed",
    )
    .await;

    let missing = client
        .respond_interrogative_value("ask-1", json!({"kind": "cancel"}))
        .await
        .expect_err("missing interrogative");
    assert_eq!(missing.status(), Some(404));

    sub.shutdown().await;
    handle.shutdown().await;
}

#[test]
fn sync_event_envelope_and_multistep_thinking_turn_history_projection() {
    // 1. Exact live Polytoken 0.10.3 SSE frame on GET /events?after=<cursor>.
    let live_sse = r#"{"seq":null,"emitted_at":"2026-12-14T13:52:51.301750Z","session_id":"0ge5z3-crate","event":{"revision":"108","lineage":"z2hKaeMQguQdUQZBYRBZoQ","emitted_at":"2026-12-14T13:52:51.301750Z","record":{"type":"stream_block_delta","block_id":"01a274d3-bd70-7090-b3fc-e1c0c7311d86:1","delta":" need"}}}"#;
    let decoded =
        pt_wire::decode_strict::<pt_wire::SyncEventEnvelope>(pt_wire::WireStreamKind::Sync, live_sse)
            .expect("live sync event envelope decodes cleanly");
    assert!(
        decoded.diagnostics.is_empty(),
        "unexpected wire diagnostics: {:?}",
        decoded.diagnostics
    );
    assert_eq!(decoded.value.seq, None);
    assert_eq!(decoded.value.session_id, "0ge5z3-crate");
    assert_eq!(decoded.value.event.revision, "108");
    match decoded.value.event.record {
        pt_wire::SyncRecordKindV1::StreamBlockDelta(delta) => {
            assert_eq!(delta.delta, " need");
        }
        other => panic!("expected StreamBlockDelta, got {other:?}"),
    }

    // 1b. Negative test: bare SyncRecordV1 without the SSE outer envelope is rejected with DecodeError (no bespoke fallback).
    let bare_sync = r#"{"revision":"108","lineage":"z2hKaeMQguQdUQZBYRBZoQ","emitted_at":"2026-12-14T13:52:51.301750Z","record":{"type":"stream_block_delta","block_id":"b1","delta":" need"}}"#;
    let bare_err = pt_wire::decode_strict::<pt_wire::SyncEventEnvelope>(
        pt_wire::WireStreamKind::Sync,
        bare_sync,
    )
    .expect_err("bare SyncRecordV1 must not silently decode as SyncEventEnvelope");
    assert_eq!(bare_err.reason, pt_wire::UnknownWireReason::DecodeError);

    // 2. Multi-step turn in raw subagent Message history without `turn_outcome_v1` collapses to
    // CompletedCollapsed, hides superseded Thinking, and merges contiguous cross-category tool
    // calls across intervening Thinking blocks.
    let raw_items = vec![
        json!({
            "type": "user",
            "prompt_id": "p-multi",
            "emitted_at": "2026-12-14T13:52:40Z",
            "content": "What shell does rex use?"
        }),
        json!({
            "type": "assistant",
            "prompt_id": "p-multi",
            "emitted_at": "2026-12-14T13:52:42Z",
            "blocks": [
                {
                    "type": "thinking",
                    "signature": "sig-1",
                    "text": "Let me run two shell checks first."
                },
                {
                    "type": "tool_use",
                    "id": "call-sh-1",
                    "name": "shell_exec",
                    "input": { "command": "rg DEFAULT_SHELL" }
                },
                {
                    "type": "tool_use",
                    "id": "call-sh-2",
                    "name": "shell_exec",
                    "input": { "command": "ls src" }
                }
            ]
        }),
        json!({
            "type": "assistant",
            "prompt_id": "p-multi",
            "emitted_at": "2026-12-14T13:52:44Z",
            "blocks": [
                {
                    "type": "thinking",
                    "signature": "sig-2",
                    "text": "Intervening thinking block must not split contiguous tools."
                },
                {
                    "type": "tool_use",
                    "id": "call-read-1",
                    "name": "file_read",
                    "input": { "path": "src/shell.rs" }
                },
                {
                    "type": "tool_use",
                    "id": "call-edit-1",
                    "name": "file_edit_search_replace",
                    "input": {
                        "path": "src/watcher_state.json",
                        "old_string": "a",
                        "new_string": "b\nc\nd"
                    }
                }
            ]
        }),
        json!({
            "type": "tool_result",
            "prompt_id": "p-multi",
            "emitted_at": "2026-12-14T13:52:45Z",
            "results": [
                {
                    "tool_use_id": "call-read-1",
                    "is_error": false,
                    "content": { "text": "pub const DEFAULT_SHELL: &str = \"zsh\";" }
                }
            ]
        }),
        json!({
            "type": "assistant",
            "prompt_id": "p-multi",
            "emitted_at": "2026-12-14T13:52:48Z",
            "blocks": [
                {
                    "type": "thinking",
                    "signature": "sig-3",
                    "text": "Confirmed DEFAULT_SHELL is zsh."
                },
                {
                    "type": "text",
                    "text": "Rex defaults to `zsh`."
                }
            ]
        }),
    ];

    let projected = pt_client::project_subagent_history("multi", &raw_items);
    assert_eq!(projected.items.len(), 1);
    match &projected.items[0] {
        pt_bridge::TranscriptItem::Turn(turn) => {
            assert_eq!(
                turn.completion,
                TurnCompletionState::CompletedCollapsed {
                    duration_ms: Some(8000),
                    superseded_by: None,
                }
            );
            assert_eq!(
                turn.final_answer_markdown.as_deref(),
                Some("Rex defaults to `zsh`.")
            );
            assert_eq!(
                turn.activity_groups.len(),
                1,
                "expected all contiguous tools across intervening thinking to merge into 1 group, got: {:?}",
                turn.activity_groups
            );
            assert_eq!(
                turn.activity_groups[0].label,
                "2 commands, 1 file read, 1 file edit"
            );
            assert_eq!(turn.activity_groups[0].metric.as_deref(), Some("+3 -1"));
            assert_eq!(turn.activity_groups[0].items.len(), 4);
            assert_eq!(
                turn.activity_groups[0].items[2].output_text.as_deref(),
                Some("pub const DEFAULT_SHELL: &str = \"zsh\";")
            );
            assert_eq!(turn.content_order.as_ref().map(Vec::len), Some(1));
        }
        other => panic!("expected Turn, got {other:?}"),
    }
}

#[tokio::test]
async fn req006_permission_monitor_and_autodrain_hydrate_on_attach_and_reconnect_and_live_thinking_is_transient() {
    let handle = start_sim("sess-req006-monitor").await;
    let pre_client = client_for(&handle);
    pre_client
        .set_permission_monitor("bypass_plus")
        .await
        .expect("set bypass_plus before GUI attaches");
    let auto = pre_client
        .set_notification_autodrain(true)
        .await
        .expect("set autodrain before GUI attaches");
    assert!(auto.notification_autodrain);

    let sub = start_sub(&handle, SessionSubscriberConfig::default()).await;
    assert_eq!(sub.snapshot().header.permission_monitor, "bypass_plus");
    assert!(sub.snapshot().header.notification_autodrain);

    // Switch back to Standard while subscribed, then reconnect a fresh subscriber and confirm Standard persists.
    pre_client
        .set_permission_monitor("standard")
        .await
        .expect("switch back to standard");
    wait_for_snapshot(
        &sub,
        |snap| snap.header.permission_monitor == "standard",
        "live switch to standard",
    )
    .await;
    sub.shutdown().await;

    let reconnected = start_sub(&handle, SessionSubscriberConfig::default()).await;
    assert_eq!(reconnected.snapshot().header.permission_monitor, "standard");
    assert!(reconnected.snapshot().header.notification_autodrain);
    assert!(reconnected.snapshot().header.notification_autodrain_known);

    // Same-epoch failed settings hydration on reconnect: TUI flips daemon to bypass_plus while disconnected,
    // and /permission-monitor + /notification-autodrain transiently fail -> must report unknown rather than stale Standard!
    reconnected.shutdown().await;
    pre_client
        .set_permission_monitor("bypass_plus")
        .await
        .expect("TUI switches to bypass_plus while GUI disconnected");
    handle.controller().fail_next_settings_reads(1);
    let degraded = start_sub(&handle, SessionSubscriberConfig::default()).await;
    assert_eq!(degraded.snapshot().header.permission_monitor, "unknown");
    assert!(!degraded.snapshot().header.notification_autodrain_known);
    degraded.shutdown().await;

    // Also verify reducer-level same-epoch replace_baseline with None settings resets stale Standard -> unknown,
    // AND idle-/sync vs racing-/history(B) + replayed TurnStarted(B) reopens inferred-completed Turn B!
    {
        let client = client_for(&handle);
        let sync = client.get_sync().await.expect("sync");
        let state = client.get_state().await.expect("state");
        let daemon_state = client.get_daemon_state().await.expect("daemon_state");
        let mut reducer = pt_client::SessionReducer::new(metadata_for(&handle));
        let (m_seq0, a_seq0) = reducer.setting_event_seqs();
        let _ = reducer.replace_baseline(
            pt_client::BaselineInput {
                post_history_sync: Some(sync.value.clone()),
                sync: sync.clone(),
                state: state.clone(),
                daemon_state: daemon_state.clone(),
                history_items: Vec::new(),
                history_diagnostics: Vec::new(),
                history_truncation: None,
                projected_tool_meta: Default::default(),
                jobs: Vec::new(),
            jobs_diagnostics: Vec::new(),
                permission_monitor: Some("standard".to_string()),
                notification_autodrain: Some(true),
                monitor_seq_before: m_seq0,
                autodrain_seq_before: a_seq0,
            },
            SnapshotReplaceReason::Initial,
        );
        assert_eq!(reducer.snapshot().header.permission_monitor, "standard");
        assert!(reducer.snapshot().header.notification_autodrain);
        assert!(reducer.snapshot().header.notification_autodrain_known);

        // Same-epoch resync where settings endpoints fail AND history already has prompt B while /sync was idle:
        let prompt_b_history: pt_wire::PublicHistoryItemV1 = serde_json::from_value(json!({
            "raw_index": 1,
            "lineage": "abc",
            "prompt_id": "p-overlap-b",
            "emitted_at": "2026-12-14T17:10:00Z",
            "attribution": { "provenance": "user", "secret_coverage": "none" },
            "body": {
                "type": "user_message",
                "content": { "text": "Overlap prompt B", "truncated": false },
                "attachments": []
            }
        }))
        .expect("deserialize user_message history item");
        let (m_seq1, a_seq1) = reducer.setting_event_seqs();
        let _ = reducer.replace_baseline(
            pt_client::BaselineInput {
                post_history_sync: Some(sync.value.clone()),
                sync,
                state,
                daemon_state,
                history_items: vec![prompt_b_history],
                history_diagnostics: Vec::new(),
                history_truncation: None,
                projected_tool_meta: Default::default(),
                jobs: Vec::new(),
            jobs_diagnostics: Vec::new(),
                permission_monitor: None,
                notification_autodrain: None,
                monitor_seq_before: m_seq1,
                autodrain_seq_before: a_seq1,
            },
            SnapshotReplaceReason::Resync,
        );
        assert_eq!(reducer.snapshot().header.permission_monitor, "unknown");
        assert!(!reducer.snapshot().header.notification_autodrain_known);
        // Unconfirmed turn without TurnOutcomeV1 must stay InProgress rather than inferring
        // CompletedCollapsed from absence in `/sync`.
        assert!(matches!(
            find_turn(&reducer.snapshot(), "p-overlap-b")
                .expect("turn B")
                .completion,
            TurnCompletionState::InProgress { .. }
        ));

        // Now /sync/events replays TurnStarted(p-overlap-b) -> remains InProgress with phase started.
        let _ = reducer.apply_sync_record(
            &pt_wire::SyncRecordV1 {
                revision: "999".to_string(),
                emitted_at: "2026-12-14T17:10:01Z".to_string(),
                lineage: "abc".to_string(),
                record: SyncRecordKindV1::TurnStarted(pt_wire::TurnStartedSyncRecord {
                    generation: 7,
                    prompt_id: "p-overlap-b".to_string(),
                    unknown_fields: BTreeMap::new(),
                }),
                unknown_fields: BTreeMap::new(),
            },
            &[],
        );
        assert!(matches!(
            find_turn(&reducer.snapshot(), "p-overlap-b")
                .expect("turn B")
                .completion,
            TurnCompletionState::InProgress {
                phase: Some(ref phase),
                ..
            } if phase == "started"
        ));
    }

    // Verify live streaming Thinking is visible ONLY while it is the newest active item, then disappears when superseded.
    let mut reducer = pt_client::SessionReducer::new(metadata_for(&handle));
    let _ = reducer.apply_daemon_event(
        &pt_wire::DaemonEventEnvelope {
            seq: Some(1),
            emitted_at: "2026-12-14T17:00:00Z".to_string(),
            session_id: handle.session_id().to_string(),
            event: DaemonEvent::ContentBlockDelta(ContentBlockDeltaDaemonEvent {
                prompt_id: "p-live-think".to_string(),
                block_index: 0,
                delta: BlockDeltaPayload::Thinking(TextDeltaPayload {
                    text: "Streaming reasoning...".to_string(),
                    unknown_fields: BTreeMap::new(),
                }),
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    let snap_thinking = reducer.snapshot();
    let turn_thinking = find_turn(&snap_thinking, "p-live-think").expect("live turn");
    assert_eq!(turn_thinking.activity_groups.len(), 1);
    assert_eq!(turn_thinking.activity_groups[0].label, "Thinking");

    // Supersede thinking with a shell tool call -> thinking disappears, leaving only the shell tool group.
    let _ = reducer.apply_daemon_event(
        &pt_wire::DaemonEventEnvelope {
            seq: Some(2),
            emitted_at: "2026-12-14T17:00:01Z".to_string(),
            session_id: handle.session_id().to_string(),
            event: DaemonEvent::ToolCall(pt_wire::ToolCallDaemonEvent {
                prompt_id: "p-live-think".to_string(),
                call_id: "call-1".to_string(),
                name: "shell_exec".to_string(),
                input: Some(json!({ "command": "cargo check" })),
                raw_history_index: None,
                subagent_handle: None,
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    let snap_after_tool = reducer.snapshot();
    let turn_after_tool = find_turn(&snap_after_tool, "p-live-think").expect("live turn");
    assert_eq!(turn_after_tool.activity_groups.len(), 1);
    assert_eq!(turn_after_tool.activity_groups[0].label, "cargo check");

    handle.shutdown().await;
}

#[test]
fn assistant_message_boundaries_and_shared_prefix_live_deltas_preserve_progress_and_final_answer() {
    use pt_client::{SessionMetadata, SessionReducer};
    use pt_wire::{
        DaemonEvent, DaemonEventEnvelope, PublicHistoryPageV1,
    };

    let add_hist = |r: &mut SessionReducer, n: u32, body: serde_json::Value| {
        let item = json!({
            "raw_index": n,
            "lineage": "abc",
            "prompt_id": "p",
            "emitted_at": "2026-12-14T13:52:48Z",
            "attribution": { "provenance": "model", "secret_coverage": "none" },
            "body": body,
        });
        let page: PublicHistoryPageV1 = serde_json::from_value(json!({
            "checkpoint_id": "c",
            "expires_at": "",
            "items": [item],
            "total_items": n,
            "truncated": false,
        }))
        .expect("page");
        let _ = r.apply_history_page_incremental(&page, &[]);
    };
    let text = |s: &str| json!({ "type": "text", "text": { "text": s, "truncated": false } });
    let assistant = |blocks: Vec<serde_json::Value>| json!({ "type": "assistant_message", "blocks": blocks });
    let tool = || {
        json!({
            "type": "tool_use",
            "id": "c",
            "name": "file_read",
            "input": { "value": { "path": "a" }, "truncated": false }
        })
    };

    for case in 0..=8 {
        let mut r = SessionReducer::new(SessionMetadata::local("a", ""));
        if case != 3 {
            add_hist(&mut r, 1, assistant(vec![text("I will inspect."), tool()]));
        }
        match case {
            0 => add_hist(&mut r, 2, assistant(vec![text("I fixed it.")])),
            1 => {
                add_hist(&mut r, 2, assistant(vec![text("I found it.")]));
                add_hist(&mut r, 3, assistant(vec![text("Final answer.")]));
            }
            2 | 6 => {
                for chunk in ["I", " fixed it."] {
                    let ev = DaemonEvent::ContentBlockDelta(ContentBlockDeltaDaemonEvent {
                        block_index: 0,
                        delta: BlockDeltaPayload::Text(TextDeltaPayload {
                            text: chunk.to_string(),
                            unknown_fields: BTreeMap::new(),
                        }),
                        prompt_id: "p".to_string(),
                        subagent_handle: None,
                        unknown_fields: BTreeMap::new(),
                    });
                    let _ = r.apply_daemon_event(
                        &DaemonEventEnvelope {
                            seq: None,
                            emitted_at: "2026-12-14T13:52:48Z".to_string(),
                            session_id: "s".to_string(),
                            event: ev,
                            unknown_fields: BTreeMap::new(),
                        },
                        &[],
                    );
                }
                let stop = DaemonEvent::ContentBlockStop(ContentBlockStopDaemonEvent {
                    block_index: 0,
                    prompt_id: "p".to_string(),
                    subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                });
                let _ = r.apply_daemon_event(
                    &DaemonEventEnvelope {
                        seq: None,
                        emitted_at: "2026-12-14T13:52:48Z".to_string(),
                        session_id: "s".to_string(),
                        event: stop,
                        unknown_fields: BTreeMap::new(),
                    },
                    &[],
                );
                if case == 6 {
                    add_hist(&mut r, 2, assistant(vec![text("I fixed it.")]));
                }
            }
            3 | 4 => add_hist(&mut r, 2, assistant(vec![text("Part 1."), text("Part 2.")])),
            5 => add_hist(&mut r, 2, assistant(vec![text("Working on it.")])),
            7 => {
                // Zero final prose after tool step.
            }
            8 => {
                // Failed outcome must NOT promote progress text to final_answer_markdown.
                add_hist(&mut r, 2, assistant(vec![text("Partial progress before crash.")]));
            }
            _ => unreachable!(),
        }
        let outcome = match case {
            5 => "superseded",
            8 => "failed",
            _ => "completed",
        };
        add_hist(
            &mut r,
            4,
            json!({
                "type": "turn_outcome_v1",
                "prompt_id": "p",
                "ended_at": "2026-12-14T13:52:49Z",
                "outcome": outcome
            }),
        );
        // In case 2 (final-before-history), also verify late arrival of AssistantMessage 2 does not duplicate!
        if case == 2 {
            let snap_before_hist = r.snapshot();
            let turn_before = find_turn(&snap_before_hist, "p").expect("turn");
            assert_eq!(turn_before.pre_answer_prose, vec!["I will inspect."]);
            assert_eq!(
                turn_before.final_answer_markdown.as_deref(),
                Some("I fixed it.")
            );
            add_hist(&mut r, 5, assistant(vec![text("I fixed it.")]));
        }
        let snap = r.snapshot();
        let turn = find_turn(&snap, "p").expect("turn");
        match case {
            0 | 2 | 6 => {
                assert_eq!(turn.pre_answer_prose, vec!["I will inspect."], "case {case}");
                assert_eq!(
                    turn.final_answer_markdown.as_deref(),
                    Some("I fixed it."),
                    "case {case}"
                );
            }
            1 => {
                assert_eq!(
                    turn.pre_answer_prose,
                    vec!["I will inspect.", "I found it."],
                    "case 1"
                );
                assert_eq!(
                    turn.final_answer_markdown.as_deref(),
                    Some("Final answer."),
                    "case 1"
                );
            }
            3 => {
                assert!(turn.pre_answer_prose.is_empty(), "case 3");
                assert_eq!(
                    turn.final_answer_markdown.as_deref(),
                    Some("Part 1.\n\nPart 2."),
                    "case 3"
                );
            }
            4 => {
                assert_eq!(turn.pre_answer_prose, vec!["I will inspect."], "case 4");
                assert_eq!(
                    turn.final_answer_markdown.as_deref(),
                    Some("Part 1.\n\nPart 2."),
                    "case 4"
                );
            }
            5 => {
                assert_eq!(turn.pre_answer_prose, vec!["I will inspect."], "case 5");
                assert_eq!(
                    turn.final_answer_markdown.as_deref(),
                    Some("Working on it."),
                    "case 5"
                );
            }
            7 => {
                assert_eq!(turn.pre_answer_prose, vec!["I will inspect."], "case 7");
                assert_eq!(turn.final_answer_markdown, None, "case 7");
            }
            8 => {
                assert_eq!(
                    turn.pre_answer_prose,
                    vec!["I will inspect.", "Partial progress before crash."],
                    "case 8"
                );
                assert_eq!(turn.final_answer_markdown, None, "case 8");
                assert!(matches!(turn.completion, TurnCompletionState::Failed { .. }));
            }
            _ => unreachable!(),
        }
    }
}

#[tokio::test]
async fn sync_event_stream_reader_surfaces_bare_record_as_decode_error_diagnostic() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock sse server");
    let addr = listener.local_addr().expect("local addr");
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.expect("accept");
        let mut req_buf = [0u8; 1024];
        let _ = socket.read(&mut req_buf).await;
        let bare_frame = r#"{"revision":"108","lineage":"z2hKaeMQguQdUQZBYRBZoQ","emitted_at":"2026-12-14T13:52:51.301750Z","record":{"type":"stream_block_delta","block_id":"b1","delta":" need"}}"#;
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\ndata: {bare_frame}\n\n"
        );
        socket
            .write_all(response.as_bytes())
            .await
            .expect("write sse frame");
        let _ = socket.shutdown().await;
    });

    let client = DaemonClient::new(
        format!("http://{addr}"),
        ZeroizingToken::new("test-token"),
    );
    let mut stream = client
        .open_sync_event_stream("0")
        .await
        .expect("open sync stream");
    match stream.next_frame().await.expect("next frame") {
        Some(pt_client::WireFrame::Diagnostic(diag)) => {
            assert_eq!(diag.reason, pt_wire::UnknownWireReason::DecodeError);
            assert_eq!(diag.stream, pt_wire::WireStreamKind::Sync);
        }
        other => panic!("expected WireFrame::Diagnostic(DecodeError), got {other:?}"),
    }
    server.await.expect("server task");
}

#[tokio::test]
async fn history_replay_timestamps_use_emitted_at_or_uuidv7_and_never_transmission_time() {
    // Verify UUIDv7 decoding against exact session log example:
    // 01a27549-cd60-7e92-8724-f2deb9cc794f -> 2026-12-14T16:01:40.704Z (1797264100704 ms).
    let expected_v7_ms = pt_client::parse_rfc3339_ms("2026-12-14T16:01:40.704Z").expect("rfc3339");
    assert_eq!(
        pt_client::parse_uuid_v7_ms("01a27549-cd60-7e92-8724-f2deb9cc794f"),
        Some(expected_v7_ms)
    );
    // Non-v7 UUID (v4), malformed tail, and arbitrary strings return None.
    assert_eq!(
        pt_client::parse_uuid_v7_ms("550e8400-e29b-41d4-a716-446655440000"),
        None
    );
    assert_eq!(
        pt_client::parse_uuid_v7_ms("01a27549-cd60-7e92-8724-f2deb9cc794Z"),
        None
    );
    assert_eq!(pt_client::parse_uuid_v7_ms("turn-42"), None);

    let handle = start_sim("sess-ts-replay").await;
    let client = client_for(&handle);
    let sync = client.get_sync().await.expect("sync");
    let state = client.get_state().await.expect("state");
    let daemon_state = client.get_daemon_state().await.expect("daemon_state");

    let mut reducer = pt_client::SessionReducer::new(metadata_for(&handle));
    let (m_seq, a_seq) = reducer.setting_event_seqs();

    // Turn 1: user + dated intermediate assistant + undated final assistant (no TurnOutcomeV1)
    // -> must NOT inherit the intermediate assistant's timestamp as ended_at_ms!
    let user_v7: pt_wire::PublicHistoryItemV1 = serde_json::from_value(json!({
        "raw_index": 34,
        "lineage": "abc",
        "prompt_id": "01a27549-cd60-7e92-8724-f2deb9cc794f",
        "attribution": { "provenance": "user", "secret_coverage": "none" },
        "body": {
            "type": "user_message",
            "content": { "text": "Historical UUIDv7 prompt", "truncated": false },
            "attachments": []
        }
    }))
    .expect("deserialize user_v7");
    let asst_v7_mid: pt_wire::PublicHistoryItemV1 = serde_json::from_value(json!({
        "raw_index": 35,
        "lineage": "abc",
        "prompt_id": "01a27549-cd60-7e92-8724-f2deb9cc794f",
        "emitted_at": "2026-12-14T16:01:50.704Z",
        "attribution": { "provenance": "assistant", "secret_coverage": "none" },
        "body": {
            "type": "assistant_message",
            "blocks": [{
                "type": "text",
                "text": { "text": "Intermediate dated message.", "truncated": false }
            }]
        }
    }))
    .expect("deserialize asst_v7_mid");
    let asst_v7_final: pt_wire::PublicHistoryItemV1 = serde_json::from_value(json!({
        "raw_index": 36,
        "lineage": "abc",
        "prompt_id": "01a27549-cd60-7e92-8724-f2deb9cc794f",
        "attribution": { "provenance": "assistant", "secret_coverage": "none" },
        "body": {
            "type": "assistant_message",
            "blocks": [{
                "type": "text",
                "text": { "text": "Historical reply without emitted_at.", "truncated": false }
            }]
        }
    }))
    .expect("deserialize asst_v7_final");

    // Turn 2: non-UUID prompt_id with NO emitted_at -> neither started_at_ms nor ended_at_ms may be stamped with now_ms().
    let user_no_ts: pt_wire::PublicHistoryItemV1 = serde_json::from_value(json!({
        "raw_index": 37,
        "lineage": "abc",
        "prompt_id": "legacy-prompt-no-ts",
        "attribution": { "provenance": "user", "secret_coverage": "none" },
        "body": {
            "type": "user_message",
            "content": { "text": "Legacy prompt without any timestamp", "truncated": false },
            "attachments": []
        }
    }))
    .expect("deserialize user_no_ts");

    // Turn 3: dated final assistant message -> ended_at_ms matches the actual final assistant timestamp!
    let final_ts_ms = pt_client::parse_rfc3339_ms("2026-12-14T16:02:10.000Z").expect("final ts");
    let user_dated_final: pt_wire::PublicHistoryItemV1 = serde_json::from_value(json!({
        "raw_index": 38,
        "lineage": "abc",
        "prompt_id": "01a27549-cd60-7e92-8724-f2deb9cc794e",
        "attribution": { "provenance": "user", "secret_coverage": "none" },
        "body": {
            "type": "user_message",
            "content": { "text": "Prompt with dated final answer", "truncated": false },
            "attachments": []
        }
    }))
    .expect("deserialize user_dated_final");
    let asst_dated_final: pt_wire::PublicHistoryItemV1 = serde_json::from_value(json!({
        "raw_index": 39,
        "lineage": "abc",
        "prompt_id": "01a27549-cd60-7e92-8724-f2deb9cc794e",
        "emitted_at": "2026-12-14T16:02:10.000Z",
        "attribution": { "provenance": "assistant", "secret_coverage": "none" },
        "body": {
            "type": "assistant_message",
            "blocks": [{
                "type": "text",
                "text": { "text": "Dated final answer.", "truncated": false }
            }]
        }
    }))
    .expect("deserialize asst_dated_final");

    let _ = reducer.replace_baseline(
        pt_client::BaselineInput {
            post_history_sync: Some(sync.value.clone()),
            sync,
            state,
            daemon_state,
            history_items: vec![
                user_v7,
                asst_v7_mid,
                asst_v7_final,
                user_no_ts,
                user_dated_final,
                asst_dated_final,
            ],
            history_diagnostics: Vec::new(),
            history_truncation: None,
            projected_tool_meta: Default::default(),
            jobs: Vec::new(),
            jobs_diagnostics: Vec::new(),
            permission_monitor: Some("standard".to_string()),
            notification_autodrain: Some(false),
            monitor_seq_before: m_seq,
            autodrain_seq_before: a_seq,
        },
        SnapshotReplaceReason::Initial,
    );

    let snap = reducer.snapshot();
    let t1 = find_turn(&snap, "01a27549-cd60-7e92-8724-f2deb9cc794f").expect("turn 1");
    assert_eq!(t1.started_at_ms, Some(expected_v7_ms));
    assert_eq!(t1.ended_at_ms, None);

    let t2 = find_turn(&snap, "legacy-prompt-no-ts").expect("turn 2");
    assert_eq!(t2.started_at_ms, None);
    assert_eq!(t2.ended_at_ms, None);

    let t3 = find_turn(&snap, "01a27549-cd60-7e92-8724-f2deb9cc794e").expect("turn 3");
    assert_eq!(t3.started_at_ms, Some(expected_v7_ms));
    assert_eq!(t3.ended_at_ms, Some(final_ts_ms));
}

fn extract_queued_inputs(events: &[BridgeEvent]) -> Option<&[pt_bridge::QueuedInputPreview]> {
    events.iter().rev().find_map(|ev| match ev {
        BridgeEvent::SessionTurnDelta { queued_inputs, .. }
        | BridgeEvent::SessionQueueUpdated { queued_inputs, .. } => Some(queued_inputs.as_slice()),
        _ => None,
    })
}

#[tokio::test]
async fn queue_item_removed_with_remaining_items_emits_updated_queued_inputs_and_revision() {
    let handle = start_sim("sess-q-rem").await;
    let client = client_for(&handle);
    let sync = client.get_sync().await.expect("sync");
    let state = client.get_state().await.expect("state");
    let daemon_state = client.get_daemon_state().await.expect("daemon_state");

    let mut reducer = pt_client::SessionReducer::new(metadata_for(&handle));
    let (m_seq, a_seq) = reducer.setting_event_seqs();
    let _ = reducer.replace_baseline(
        pt_client::BaselineInput {
            post_history_sync: Some(sync.value.clone()),
            sync,
            state,
            daemon_state,
            history_items: Vec::new(),
            history_diagnostics: Vec::new(),
            history_truncation: None,
            projected_tool_meta: Default::default(),
            jobs: Vec::new(),
            jobs_diagnostics: Vec::new(),
            permission_monitor: None,
            notification_autodrain: None,
            monitor_seq_before: m_seq,
            autodrain_seq_before: a_seq,
        },
        SnapshotReplaceReason::Initial,
    );

    // Start a turn; queue-only mutations must still emit lightweight SessionQueueUpdated events.
    let _ = reducer.apply_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "1".to_string(),
            emitted_at: "2026-12-19T20:00:00Z".to_string(),
            lineage: "abc".to_string(),
            record: SyncRecordKindV1::TurnStarted(pt_wire::TurnStartedSyncRecord {
                generation: 1,
                prompt_id: "p-active".to_string(),
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );

    // Queue item 1 -> PromptQueued immediately emits an update.
    let ev1 = reducer.apply_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "2".to_string(),
            emitted_at: "2026-12-19T20:00:01Z".to_string(),
            lineage: "abc".to_string(),
            record: SyncRecordKindV1::PromptQueued(pt_wire::PromptQueuedSyncRecord {
                queue_item_id: "q-1".to_string(),
                item: Some(pt_wire::PublicQueuedInputV1 {
                    queue_item_id: "q-1".to_string(),
                    content_preview: "First queued".to_string(),
                    image_count: 0,
                    unknown_fields: BTreeMap::new(),
                }),
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    let q_after_1 = extract_queued_inputs(&ev1).expect("PromptQueued must emit queue update");
    assert_eq!(q_after_1.len(), 1);
    assert_eq!(q_after_1[0].id, "q-1");

    let _ = reducer.apply_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "3".to_string(),
            emitted_at: "2026-12-19T20:00:01Z".to_string(),
            lineage: "abc".to_string(),
            record: SyncRecordKindV1::QueueChanged(pt_wire::QueueChangedSyncRecord {
                queue_revision: "5".to_string(),
                size: 1,
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );

    // Queue item 2 + QueueChanged(rev=6, size=2).
    let _ = reducer.apply_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "4".to_string(),
            emitted_at: "2026-12-19T20:00:02Z".to_string(),
            lineage: "abc".to_string(),
            record: SyncRecordKindV1::PromptQueued(pt_wire::PromptQueuedSyncRecord {
                queue_item_id: "q-2".to_string(),
                item: Some(pt_wire::PublicQueuedInputV1 {
                    queue_item_id: "q-2".to_string(),
                    content_preview: "Second queued".to_string(),
                    image_count: 1,
                    unknown_fields: BTreeMap::new(),
                }),
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    let ev2 = reducer.apply_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "5".to_string(),
            emitted_at: "2026-12-19T20:00:02Z".to_string(),
            lineage: "abc".to_string(),
            record: SyncRecordKindV1::QueueChanged(pt_wire::QueueChangedSyncRecord {
                queue_revision: "6".to_string(),
                size: 2,
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    let q_after_2 = extract_queued_inputs(&ev2).expect("QueueChanged must emit queue update");
    assert_eq!(q_after_2.len(), 2);
    assert_eq!(q_after_2[1].queue_revision, Some(6));

    // Remove q-2 while q-1 remains -> QueueItemRemoved MUST immediately emit updated queued_inputs.
    let ev_rem = reducer.apply_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "6".to_string(),
            emitted_at: "2026-12-19T20:00:03Z".to_string(),
            lineage: "abc".to_string(),
            record: SyncRecordKindV1::QueueItemRemoved(pt_wire::QueueItemRemovedSyncRecord {
                queue_item_id: "q-2".to_string(),
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    let q_after_rem =
        extract_queued_inputs(&ev_rem).expect("QueueItemRemoved must emit updated queued_inputs");
    assert_eq!(q_after_rem.len(), 1);
    assert_eq!(q_after_rem[0].id, "q-1");

    // QueueChanged(rev=7, size=1) advances revision while keeping q-1.
    let ev_chg = reducer.apply_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "7".to_string(),
            emitted_at: "2026-12-19T20:00:03Z".to_string(),
            lineage: "abc".to_string(),
            record: SyncRecordKindV1::QueueChanged(pt_wire::QueueChangedSyncRecord {
                queue_revision: "7".to_string(),
                size: 1,
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    let q_after_chg =
        extract_queued_inputs(&ev_chg).expect("QueueChanged(size > 0) must emit updated revision");
    assert_eq!(q_after_chg.len(), 1);
    assert_eq!(q_after_chg[0].id, "q-1");
    assert_eq!(q_after_chg[0].queue_revision, Some(7));
}

#[tokio::test]
async fn esc_drain_and_dequeue_daemon_events_clear_delivered_items_and_prevent_stale_resurrection() {
    let handle = start_sim("sess-q-esc").await;
    let client = client_for(&handle);
    let mut sync = client.get_sync().await.expect("sync");
    sync.value.queue.revision = "6".to_string();
    sync.value.queue.items = vec![
        pt_wire::PublicQueuedInputV1 {
            queue_item_id: "q-esc-1".to_string(),
            content_preview: "Submit on Esc".to_string(),
            image_count: 0,
            unknown_fields: BTreeMap::new(),
        },
        pt_wire::PublicQueuedInputV1 {
            queue_item_id: "q-esc-2".to_string(),
            content_preview: "Still waiting".to_string(),
            image_count: 0,
            unknown_fields: BTreeMap::new(),
        },
    ];
    let state = client.get_state().await.expect("state");
    let daemon_state = client.get_daemon_state().await.expect("daemon_state");

    let mut reducer = pt_client::SessionReducer::new(metadata_for(&handle));
    let (m_seq, a_seq) = reducer.setting_event_seqs();
    let _ = reducer.replace_baseline(
        pt_client::BaselineInput {
            post_history_sync: Some(sync.value.clone()),
            sync,
            state,
            daemon_state,
            history_items: Vec::new(),
            history_diagnostics: Vec::new(),
            history_truncation: None,
            projected_tool_meta: Default::default(),
            jobs: Vec::new(),
            jobs_diagnostics: Vec::new(),
            permission_monitor: None,
            notification_autodrain: None,
            monitor_seq_before: m_seq,
            autodrain_seq_before: a_seq,
        },
        SnapshotReplaceReason::Initial,
    );

    // Active turn is running.
    let _ = reducer.apply_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "10".to_string(),
            emitted_at: "2026-12-19T20:01:00Z".to_string(),
            lineage: "abc".to_string(),
            record: SyncRecordKindV1::TurnStarted(pt_wire::TurnStartedSyncRecord {
                generation: 1,
                prompt_id: "p-running".to_string(),
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );

    // Esc cancels the turn and Polytoken immediately drains q-esc-1 via PendingTurnInputDrained (rev 7).
    let ev_drained = reducer.apply_daemon_event(
        &pt_wire::DaemonEventEnvelope {
            seq: Some(11),
            emitted_at: "2026-12-19T20:01:01Z".to_string(),
            session_id: handle.session_id().to_string(),
            event: DaemonEvent::PendingTurnInputDrained(
                pt_wire::PendingTurnInputDrainedDaemonEvent {
                    admission_prompt_ids: vec!["q-esc-1".to_string()],
                    content: "Submit on Esc".to_string(),
                    final_prompt_id: "p-submitted-from-queue".to_string(),
                    item_ids: vec!["q-esc-1".to_string()],
                    queue_revision: 7,
                    raw_history_index: 2,
                    resolved_references: Vec::new(),
                    subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                },
            ),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    let q_after_drain =
        extract_queued_inputs(&ev_drained).expect("PendingTurnInputDrained must emit queue update");
    assert_eq!(q_after_drain.len(), 1);
    assert_eq!(q_after_drain[0].id, "q-esc-2");
    assert_eq!(
        q_after_drain[0].queue_revision,
        Some(7),
        "remaining queued item must carry updated revision 7"
    );

    // Delayed out-of-order sync records from revision 6 must not resurrect q-esc-1 or roll back revision.
    let _ = reducer.apply_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "11".to_string(),
            emitted_at: "2026-12-19T20:01:00Z".to_string(),
            lineage: "abc".to_string(),
            record: SyncRecordKindV1::PromptQueued(pt_wire::PromptQueuedSyncRecord {
                queue_item_id: "q-esc-1".to_string(),
                item: Some(pt_wire::PublicQueuedInputV1 {
                    queue_item_id: "q-esc-1".to_string(),
                    content_preview: "Submit on Esc".to_string(),
                    image_count: 0,
                    unknown_fields: BTreeMap::new(),
                }),
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    let _ = reducer.apply_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "12".to_string(),
            emitted_at: "2026-12-19T20:01:00Z".to_string(),
            lineage: "abc".to_string(),
            record: SyncRecordKindV1::QueueChanged(pt_wire::QueueChangedSyncRecord {
                queue_revision: "6".to_string(),
                size: 2,
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    let snap = reducer.snapshot();
    assert_eq!(snap.queued_inputs.len(), 1);
    assert_eq!(snap.queued_inputs[0].id, "q-esc-2");
    assert_eq!(snap.queued_inputs[0].queue_revision, Some(7));

    // Dequeue q-esc-2 via PendingTurnInputDequeued (rev 8) clears the queue immediately.
    let ev_deq = reducer.apply_daemon_event(
        &pt_wire::DaemonEventEnvelope {
            seq: Some(12),
            emitted_at: "2026-12-19T20:01:02Z".to_string(),
            session_id: handle.session_id().to_string(),
            event: DaemonEvent::PendingTurnInputDequeued(
                pt_wire::PendingTurnInputDequeuedDaemonEvent {
                    item_id: "q-esc-2".to_string(),
                    queue_revision: 8,
                    subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                },
            ),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    let q_after_deq =
        extract_queued_inputs(&ev_deq).expect("PendingTurnInputDequeued must emit queue update");
    assert!(q_after_deq.is_empty());
    assert!(reducer.snapshot().queued_inputs.is_empty());
}

#[tokio::test]
async fn queue_changed_size_zero_emits_session_queue_updated_without_turns() {
    let handle = start_sim("sess-q-noturn").await;
    let client = client_for(&handle);
    let mut sync = client.get_sync().await.expect("sync");
    sync.value.queue.revision = "3".to_string();
    sync.value.queue.items = vec![pt_wire::PublicQueuedInputV1 {
        queue_item_id: "q-noturn-1".to_string(),
        content_preview: "Queued before turn".to_string(),
        image_count: 0,
        unknown_fields: BTreeMap::new(),
    }];
    let state = client.get_state().await.expect("state");
    let daemon_state = client.get_daemon_state().await.expect("daemon_state");

    let mut reducer = pt_client::SessionReducer::new(metadata_for(&handle));
    let (m_seq, a_seq) = reducer.setting_event_seqs();
    let _ = reducer.replace_baseline(
        pt_client::BaselineInput {
            post_history_sync: Some(sync.value.clone()),
            sync,
            state,
            daemon_state,
            history_items: Vec::new(),
            history_diagnostics: Vec::new(),
            history_truncation: None,
            projected_tool_meta: Default::default(),
            jobs: Vec::new(),
            jobs_diagnostics: Vec::new(),
            permission_monitor: None,
            notification_autodrain: None,
            monitor_seq_before: m_seq,
            autodrain_seq_before: a_seq,
        },
        SnapshotReplaceReason::Initial,
    );
    assert_eq!(reducer.snapshot().queued_inputs.len(), 1);

    // No turns exist in slots yet; QueueChanged(size=0) must still emit SessionQueueUpdated.
    let events = reducer.apply_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "4".to_string(),
            emitted_at: "2026-12-19T20:02:00Z".to_string(),
            lineage: "abc".to_string(),
            record: SyncRecordKindV1::QueueChanged(pt_wire::QueueChangedSyncRecord {
                queue_revision: "4".to_string(),
                size: 0,
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    assert!(
        events.iter().any(|ev| matches!(
            ev,
            BridgeEvent::SessionQueueUpdated { queued_inputs, .. } if queued_inputs.is_empty()
        )),
        "expected SessionQueueUpdated with empty queued_inputs, got {events:?}"
    );
    assert!(reducer.snapshot().queued_inputs.is_empty());
}

#[tokio::test]
async fn queue_changed_nonzero_size_mismatch_requests_baseline_resync() {
    let handle = start_sim("sess-q-mismatch").await;
    let client = client_for(&handle);
    let mut sync = client.get_sync().await.expect("sync");
    sync.value.queue.revision = "6".to_string();
    sync.value.queue.items = vec![pt_wire::PublicQueuedInputV1 {
        queue_item_id: "q-a".to_string(),
        content_preview: "Item A".to_string(),
        image_count: 0,
        unknown_fields: BTreeMap::new(),
    }];
    let state = client.get_state().await.expect("state");
    let daemon_state = client.get_daemon_state().await.expect("daemon_state");

    let mut reducer = pt_client::SessionReducer::new(metadata_for(&handle));
    let (m_seq, a_seq) = reducer.setting_event_seqs();
    let _ = reducer.replace_baseline(
        pt_client::BaselineInput {
            post_history_sync: Some(sync.value.clone()),
            sync,
            state,
            daemon_state,
            history_items: Vec::new(),
            history_diagnostics: Vec::new(),
            history_truncation: None,
            projected_tool_meta: Default::default(),
            jobs: Vec::new(),
            jobs_diagnostics: Vec::new(),
            permission_monitor: None,
            notification_autodrain: None,
            monitor_seq_before: m_seq,
            autodrain_seq_before: a_seq,
        },
        SnapshotReplaceReason::Initial,
    );

    // Missed A's daemon drain during disconnect; daemon reconnects and delivers enqueue B at rev 8.
    let _ = reducer.apply_daemon_event(
        &pt_wire::DaemonEventEnvelope {
            seq: Some(20),
            emitted_at: "2026-12-19T20:03:00Z".to_string(),
            session_id: handle.session_id().to_string(),
            event: DaemonEvent::PendingTurnInputQueued(
                pt_wire::PendingTurnInputQueuedDaemonEvent {
                    admission_prompt_id: "q-b".to_string(),
                    item_id: "q-b".to_string(),
                    content: "Item B".to_string(),
                    images: Vec::new(),
                    queue_revision: 8,
                    subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                },
            ),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    assert_eq!(reducer.snapshot().queued_inputs.len(), 2);
    assert!(reducer.take_resync_request().is_none());

    // Sync catches up with stale QueueChanged(7, 0) -> ignored because 7 < 8.
    let _ = reducer.apply_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "10".to_string(),
            emitted_at: "2026-12-19T20:02:58Z".to_string(),
            lineage: "abc".to_string(),
            record: SyncRecordKindV1::QueueChanged(pt_wire::QueueChangedSyncRecord {
                queue_revision: "7".to_string(),
                size: 0,
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    assert!(reducer.take_resync_request().is_none());

    // Sync delivers PromptQueued(B) and QueueChanged(8, 1); local queue still has [A, B] (len 2 != 1).
    let _ = reducer.apply_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "11".to_string(),
            emitted_at: "2026-12-19T20:03:00Z".to_string(),
            lineage: "abc".to_string(),
            record: SyncRecordKindV1::PromptQueued(pt_wire::PromptQueuedSyncRecord {
                queue_item_id: "q-b".to_string(),
                item: Some(pt_wire::PublicQueuedInputV1 {
                    queue_item_id: "q-b".to_string(),
                    content_preview: "Item B".to_string(),
                    image_count: 0,
                    unknown_fields: BTreeMap::new(),
                }),
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    let _ = reducer.apply_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "12".to_string(),
            emitted_at: "2026-12-19T20:03:00Z".to_string(),
            lineage: "abc".to_string(),
            record: SyncRecordKindV1::QueueChanged(pt_wire::QueueChangedSyncRecord {
                queue_revision: "8".to_string(),
                size: 1,
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );

    let resync = reducer
        .take_resync_request()
        .expect("nonzero QueueChanged size mismatch must request a baseline resync");
    assert_eq!(resync.1, SnapshotReplaceReason::Resync);
}

#[tokio::test]
async fn stale_pending_turn_input_queued_does_not_insert_after_newer_empty_queue() {
    let handle = start_sim("sess-q-stale-enq").await;
    let client = client_for(&handle);
    let mut sync = client.get_sync().await.expect("sync");
    sync.value.queue.revision = "6".to_string();
    sync.value.queue.items = vec![pt_wire::PublicQueuedInputV1 {
        queue_item_id: "q-old".to_string(),
        content_preview: "Old item".to_string(),
        image_count: 0,
        unknown_fields: BTreeMap::new(),
    }];
    let state = client.get_state().await.expect("state");
    let daemon_state = client.get_daemon_state().await.expect("daemon_state");

    let mut reducer = pt_client::SessionReducer::new(metadata_for(&handle));
    let (m_seq, a_seq) = reducer.setting_event_seqs();
    let _ = reducer.replace_baseline(
        pt_client::BaselineInput {
            post_history_sync: Some(sync.value.clone()),
            sync,
            state,
            daemon_state,
            history_items: Vec::new(),
            history_diagnostics: Vec::new(),
            history_truncation: None,
            projected_tool_meta: Default::default(),
            jobs: Vec::new(),
            jobs_diagnostics: Vec::new(),
            permission_monitor: None,
            notification_autodrain: None,
            monitor_seq_before: m_seq,
            autodrain_seq_before: a_seq,
        },
        SnapshotReplaceReason::Initial,
    );

    // Authoritative empty queue at rev 7.
    let _ = reducer.apply_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "10".to_string(),
            emitted_at: "2026-12-19T20:04:00Z".to_string(),
            lineage: "abc".to_string(),
            record: SyncRecordKindV1::QueueChanged(pt_wire::QueueChangedSyncRecord {
                queue_revision: "7".to_string(),
                size: 0,
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    assert!(reducer.snapshot().queued_inputs.is_empty());

    // Stale daemon enqueue at rev 6 must be ignored.
    let events = reducer.apply_daemon_event(
        &pt_wire::DaemonEventEnvelope {
            seq: Some(21),
            emitted_at: "2026-12-19T20:03:59Z".to_string(),
            session_id: handle.session_id().to_string(),
            event: DaemonEvent::PendingTurnInputQueued(
                pt_wire::PendingTurnInputQueuedDaemonEvent {
                    admission_prompt_id: "q-stale".to_string(),
                    item_id: "q-stale".to_string(),
                    content: "Stale item".to_string(),
                    images: Vec::new(),
                    queue_revision: 6,
                    subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                },
            ),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    assert!(
        events.is_empty(),
        "stale PendingTurnInputQueued must not emit queue update, got {events:?}"
    );
    assert!(reducer.snapshot().queued_inputs.is_empty());
}

#[tokio::test]
async fn newer_revision_enqueue_is_not_suppressed_by_earlier_removal_of_same_id() {
    let handle = start_sim("sess-q-rev-scope").await;
    let client = client_for(&handle);
    let mut sync = client.get_sync().await.expect("sync");
    sync.value.queue.revision = "6".to_string();
    sync.value.queue.items = vec![pt_wire::PublicQueuedInputV1 {
        queue_item_id: "q-reused".to_string(),
        content_preview: "Original".to_string(),
        image_count: 0,
        unknown_fields: BTreeMap::new(),
    }];
    let state = client.get_state().await.expect("state");
    let daemon_state = client.get_daemon_state().await.expect("daemon_state");

    let mut reducer = pt_client::SessionReducer::new(metadata_for(&handle));
    let (m_seq, a_seq) = reducer.setting_event_seqs();
    let _ = reducer.replace_baseline(
        pt_client::BaselineInput {
            post_history_sync: Some(sync.value.clone()),
            sync,
            state,
            daemon_state,
            history_items: Vec::new(),
            history_diagnostics: Vec::new(),
            history_truncation: None,
            projected_tool_meta: Default::default(),
            jobs: Vec::new(),
            jobs_diagnostics: Vec::new(),
            permission_monitor: None,
            notification_autodrain: None,
            monitor_seq_before: m_seq,
            autodrain_seq_before: a_seq,
        },
        SnapshotReplaceReason::Initial,
    );

    // Remove q-reused at rev 7.
    let _ = reducer.apply_daemon_event(
        &pt_wire::DaemonEventEnvelope {
            seq: Some(30),
            emitted_at: "2026-12-19T20:05:00Z".to_string(),
            session_id: handle.session_id().to_string(),
            event: DaemonEvent::PendingTurnInputDequeued(
                pt_wire::PendingTurnInputDequeuedDaemonEvent {
                    item_id: "q-reused".to_string(),
                    queue_revision: 7,
                    subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                },
            ),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    assert!(reducer.snapshot().queued_inputs.is_empty());

    // Genuinely newer enqueue of the same ID at rev 8 must succeed and emit SessionQueueUpdated.
    let events = reducer.apply_daemon_event(
        &pt_wire::DaemonEventEnvelope {
            seq: Some(31),
            emitted_at: "2026-12-19T20:05:01Z".to_string(),
            session_id: handle.session_id().to_string(),
            event: DaemonEvent::PendingTurnInputQueued(
                pt_wire::PendingTurnInputQueuedDaemonEvent {
                    admission_prompt_id: "q-reused".to_string(),
                    item_id: "q-reused".to_string(),
                    content: "Re-enqueued".to_string(),
                    images: Vec::new(),
                    queue_revision: 8,
                    subagent_handle: None,
                    unknown_fields: BTreeMap::new(),
                },
            ),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    assert!(
        events.iter().any(|ev| matches!(
            ev,
            BridgeEvent::SessionQueueUpdated { queued_inputs, .. }
                if queued_inputs.len() == 1
                    && queued_inputs[0].id == "q-reused"
                    && queued_inputs[0].queue_revision == Some(8)
        )),
        "expected SessionQueueUpdated with re-enqueued item at rev 8, got {events:?}"
    );
    let snap = reducer.snapshot();
    assert_eq!(snap.queued_inputs.len(), 1);
    assert_eq!(snap.queued_inputs[0].id, "q-reused");
    assert_eq!(snap.queued_inputs[0].preview, "Re-enqueued");
    assert_eq!(snap.queued_inputs[0].queue_revision, Some(8));
}

#[tokio::test]
async fn baseline_follows_all_pages_to_tail_windows_snapshot_and_loads_older_turns() {
    let mut cfg = SimConfig::new().with_history_page_item_limit(3);
    for idx in 1..=8 {
        cfg = cfg.with_seeded_turn(
            format!("prompt {idx}"),
            ScriptedTurn::new().with_prose(format!("answer {idx}")),
        );
    }
    let handle = pt_sim::SimDaemon::start(cfg).await.expect("sim");

    // 8 seeded turns produce 24 public history items across 8 wire pages of 3 items each
    // (cutting across turn boundaries on the wire). Baseline must follow next_page all the
    // way to the true tail, reduce once chronologically, and window snapshot materialization
    // to the newest 3 whole turns.
    let sub = start_sub(
        &handle,
        SessionSubscriberConfig {
            snapshot_window_turns: 3,
            older_history_page_turns: 3,
            ..SessionSubscriberConfig::default()
        },
    )
    .await;

    let snap = sub.snapshot();
    assert!(snap.has_older_history);
    let token1 = snap
        .oldest_history_token
        .clone()
        .expect("windowed snapshot must expose generation-scoped cursor");
    assert!(token1.starts_with("w:1:"));

    let initial_turns: Vec<(Option<u64>, &str)> = snap
        .transcript
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::Turn(t) => t
                .user_prompt
                .as_ref()
                .map(|p| (t.turn_index, p.text.as_str())),
            _ => None,
        })
        .collect();
    assert_eq!(
        initial_turns,
        vec![
            (Some(5), "prompt 6"),
            (Some(6), "prompt 7"),
            (Some(7), "prompt 8"),
        ]
    );

    // Page 1 of older history returns whole turns 3, 4, 5 without any daemon call.
    handle.controller().expire_history_checkpoints();
    let page1 = sub
        .subscriber()
        .load_older_history(&token1, None)
        .expect("load older page 1");
    let page1_turns: Vec<(Option<u64>, &str)> = page1
        .prepended_items
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::Turn(t) => t
                .user_prompt
                .as_ref()
                .map(|p| (t.turn_index, p.text.as_str())),
            _ => None,
        })
        .collect();
    assert_eq!(
        page1_turns,
        vec![
            (Some(2), "prompt 3"),
            (Some(3), "prompt 4"),
            (Some(4), "prompt 5"),
        ]
    );
    assert!(page1.has_older_history);
    let token2 = page1
        .oldest_history_token
        .clone()
        .expect("more older turns remain");

    // Replaying token1 after a lost/discarded response must be idempotent and
    // return the exact same page (turns 3, 4, 5), never skipping to turns 1, 2.
    let page1_replay = sub
        .subscriber()
        .load_older_history(&token1, None)
        .expect("replayed token1 must be idempotent");
    assert_eq!(page1_replay, page1);

    // Out-of-range cursor in the same generation is rejected as stale.
    assert_eq!(
        sub.subscriber()
            .load_older_history("w:1:9999", None)
            .expect_err("out-of-range slot cursor must be rejected"),
        pt_client::LoadOlderHistoryError::StaleCursor
    );

    // Page 2 returns turns 1, 2 and exhausts older history.
    let page2 = sub
        .subscriber()
        .load_older_history(&token2, None)
        .expect("load older page 2");
    let page2_turns: Vec<(Option<u64>, &str)> = page2
        .prepended_items
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::Turn(t) => t
                .user_prompt
                .as_ref()
                .map(|p| (t.turn_index, p.text.as_str())),
            _ => None,
        })
        .collect();
    assert_eq!(page2_turns, vec![(Some(0), "prompt 1"), (Some(1), "prompt 2")]);
    assert!(!page2.has_older_history);
    assert_eq!(page2.oldest_history_token, None);

    // Resync/rewind increments history_window_gen and invalidates previous cursors.
    let _ = sub
        .subscriber()
        .resync(SnapshotReplaceReason::Rewind)
        .await
        .expect("resync");
    let err = sub
        .subscriber()
        .load_older_history(&token1, None)
        .expect_err("stale cursor from prior generation must be rejected");
    assert_eq!(err, pt_client::LoadOlderHistoryError::StaleCursor);
    let post_resync = sub.snapshot();
    assert!(post_resync.has_older_history);
    assert!(post_resync
        .oldest_history_token
        .as_deref()
        .is_some_and(|t| t.starts_with("w:2:")));

    sub.shutdown().await;
    handle.shutdown().await;
}

#[tokio::test]
async fn baseline_evicts_oldest_turns_on_memory_cap_preserving_cwd_evidence_and_dedupe() {
    let mut cfg = SimConfig::new()
        .with_project_path("/tmp/pt-evict-proj")
        .with_history_page_item_limit(4);
    let preview = pt_sim::ScriptedDiffPreview::new("created a.txt", "/tmp/pt-evict-proj/sub/a.txt");
    cfg = cfg.with_seeded_turn(
        "prompt 1",
        ScriptedTurn::new()
            .with_tool_call(pt_sim::ScriptedToolCall::pushd("sub", "Changed directory"))
            .with_tool_call(pt_sim::ScriptedToolCall::file_write(
                "a.txt",
                "hello",
                "/tmp/pt-evict-proj/sub/a.txt",
                preview,
            ))
            .with_final_prose("answer 1"),
    );
    for idx in 2..=6 {
        if idx == 5 {
            let preview5 =
                pt_sim::ScriptedDiffPreview::new("created b.txt", "/tmp/pt-evict-proj/sub/b.txt");
            cfg = cfg.with_seeded_turn(
                format!("prompt {idx}"),
                ScriptedTurn::new()
                    .with_tool_call(pt_sim::ScriptedToolCall::file_write(
                        "b.txt",
                        "world",
                        "/tmp/pt-evict-proj/sub/b.txt",
                        preview5,
                    ))
                    .with_final_prose(format!("answer {idx}")),
            );
        } else {
            cfg = cfg.with_seeded_turn(
                format!("prompt {idx}"),
                ScriptedTurn::new().with_prose(format!("answer {idx}")),
            );
        }
    }
    let handle = pt_sim::SimDaemon::start(cfg).await.expect("sim");

    let subscriber = SessionSubscriber::new(client_for(&handle), metadata_for(&handle))
        .with_max_retained_turns(3)
        .with_snapshot_window_turns(2)
        .with_older_history_page_turns(2);
    let _ = subscriber
        .load_baseline(SnapshotReplaceReason::Initial)
        .await
        .expect("baseline load");

    assert_eq!(subscriber.evicted_turn_count(), 3);
    let ev_before_merge = subscriber.evidence();
    assert!(
        ev_before_merge
            .iter()
            .any(|e| e.abs_path.ends_with("/sub/a.txt") && e.turn_index == 0),
        "evidence from evicted turn 0 must preserve logical turn_index 0: {ev_before_merge:?}"
    );
    assert!(
        ev_before_merge
            .iter()
            .any(|e| e.abs_path.ends_with("/sub/b.txt") && e.turn_index == 4),
        "evidence from retained turn 5 must preserve logical turn_index 4: {ev_before_merge:?}"
    );

    // Simulating core's rewind merge against surviving_turns must keep
    // logical-index evidence for both evicted turn 0 and retained turn 4, while
    // dropping rewound entries past max surviving index (turn 6) and dropping
    // stale subagent entries whose prompt_id conflicts with an evicted turn.
    let (_, merged_after_rewind) = subscriber.merge_evidence_with_revision(|current, surviving| {
        assert_eq!(
            surviving.iter().map(|(idx, _)| *idx).collect::<Vec<_>>(),
            vec![0, 1, 2, 3, 4, 5],
            "surviving_turns must report stable logical turn indices for evicted and retained turns"
        );
        let evicted_turn0_pid = surviving[0].1.clone();
        let mut persisted = current.to_vec();
        persisted.push(pt_bridge::EvidenceEntry {
            call_id: Some("sub-evicted-valid".to_string()),
            prompt_id: evicted_turn0_pid,
            turn_index: 0,
            kind: pt_bridge::EvidenceKind::Edit,
            abs_path: "/tmp/pt-evict-proj/sub/evicted-valid-sub.txt".to_string(),
            diff_preview: None,
            subagent_id: Some("sub-valid".to_string()),
        });
        persisted.push(pt_bridge::EvidenceEntry {
            call_id: Some("sub-evicted-stale".to_string()),
            prompt_id: Some("p0-from-rewound-branch".to_string()),
            turn_index: 0,
            kind: pt_bridge::EvidenceKind::Edit,
            abs_path: "/tmp/pt-evict-proj/sub/evicted-stale-sub.txt".to_string(),
            diff_preview: None,
            subagent_id: Some("sub-stale".to_string()),
        });
        persisted.push(pt_bridge::EvidenceEntry {
            call_id: Some("rewound-past-tail".to_string()),
            prompt_id: Some("p-rewound".to_string()),
            turn_index: 6,
            kind: pt_bridge::EvidenceKind::Edit,
            abs_path: "/tmp/pt-evict-proj/sub/rewound.txt".to_string(),
            diff_preview: None,
            subagent_id: None,
        });
        pt_client::merge_reopened_evidence(persisted, current.to_vec(), surviving, true)
    });
    assert!(
        merged_after_rewind
            .iter()
            .any(|e| e.abs_path.ends_with("/sub/a.txt") && e.turn_index == 0),
        "evicted turn 0 evidence must survive rewind merge: {merged_after_rewind:?}"
    );
    assert!(
        merged_after_rewind
            .iter()
            .any(|e| e.abs_path.ends_with("/sub/evicted-valid-sub.txt") && e.turn_index == 0),
        "matching subagent evidence on evicted turn 0 must survive merge: {merged_after_rewind:?}"
    );
    assert!(
        !merged_after_rewind
            .iter()
            .any(|e| e.abs_path.ends_with("/sub/evicted-stale-sub.txt")),
        "rewound subagent evidence with conflicting prompt_id on evicted turn 0 must be dropped: {merged_after_rewind:?}"
    );
    assert!(
        merged_after_rewind
            .iter()
            .any(|e| e.abs_path.ends_with("/sub/b.txt") && e.turn_index == 4),
        "retained turn 4 evidence must survive rewind merge: {merged_after_rewind:?}"
    );
    assert!(
        !merged_after_rewind
            .iter()
            .any(|e| e.abs_path.ends_with("/sub/rewound.txt")),
        "evidence past max surviving logical turn index must be truncated: {merged_after_rewind:?}"
    );

    let snap = subscriber.snapshot();
    assert!(snap.has_older_history);
    let turns: Vec<(Option<u64>, &str)> = snap
        .transcript
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::Turn(t) => t
                .user_prompt
                .as_ref()
                .map(|p| (t.turn_index, p.text.as_str())),
            _ => None,
        })
        .collect();
    assert_eq!(turns, vec![(Some(4), "prompt 5"), (Some(5), "prompt 6")]);

    let token = snap.oldest_history_token.expect("older token");
    let older = subscriber
        .load_older_history(&token, None)
        .expect("load older");
    assert!(!older.has_older_history);
    assert_eq!(older.oldest_history_token, None);
    let notice = older
        .prepended_items
        .iter()
        .find_map(|item| match item {
            TranscriptItem::LifecycleMarker(m) if m.id == "history-evicted" => Some(m),
            _ => None,
        })
        .expect("expected explicit history-evicted SystemNotice marker");
    assert_eq!(notice.marker_type, pt_bridge::LifecycleMarkerType::SystemNotice);
    let detail = notice.detail.as_ref().expect("eviction detail");
    assert_eq!(detail["kind"], "history_evicted");
    assert_eq!(detail["evicted_turns"], 3);
    assert_eq!(detail["max_retained_turns"], 3);

    // Subsequent delta fetch from checkpoint=fresh must deduplicate by raw_index and
    // never resurrect evicted turns 1..3.
    let _ = subscriber
        .fetch_history_delta()
        .await
        .expect("delta fetch");
    let after_delta = subscriber.snapshot();
    let all_prompts: Vec<&str> = after_delta
        .transcript
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::Turn(t) => t.user_prompt.as_ref().map(|p| p.text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(all_prompts, vec!["prompt 4", "prompt 5", "prompt 6"]);

    // Appending a new live turn triggers another eviction, invalidating pre-eviction
    // cursors and assigning the new turn logical index 6 (never reusing 0..2).
    let pre_live_eviction_token = token;
    let preview7 =
        pt_sim::ScriptedDiffPreview::new("created c.txt", "/tmp/pt-evict-proj/sub/c.txt");
    handle.controller().enqueue_scripted_turn(
        ScriptedTurn::new()
            .with_tool_call(pt_sim::ScriptedToolCall::file_write(
                "c.txt",
                "new",
                "/tmp/pt-evict-proj/sub/c.txt",
                preview7,
            ))
            .with_final_prose("answer 7"),
    );
    let _ = client_for(&handle)
        .prompt("prompt 7", Vec::new())
        .await
        .expect("send prompt 7");
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let _ = subscriber.fetch_history_delta().await;
            if subscriber.evicted_turn_count() >= 4 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("live turn should trigger eviction");

    assert_eq!(
        subscriber
            .load_older_history(&pre_live_eviction_token, None)
            .expect_err("live eviction must invalidate pre-eviction cursor"),
        pt_client::LoadOlderHistoryError::StaleCursor
    );
    let after_live = subscriber.snapshot();
    let live_turns: Vec<(Option<u64>, &str)> = after_live
        .transcript
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::Turn(t) => t
                .user_prompt
                .as_ref()
                .map(|p| (t.turn_index, p.text.as_str())),
            _ => None,
        })
        .collect();
    assert_eq!(
        live_turns,
        vec![(Some(4), "prompt 5"), (Some(5), "prompt 6"), (Some(6), "prompt 7")]
    );
    assert!(
        subscriber
            .evidence()
            .iter()
            .any(|e| e.abs_path.ends_with("/sub/c.txt") && e.turn_index == 6),
        "new post-eviction turn evidence must use logical turn_index 6: {:?}",
        subscriber.evidence()
    );

    handle.shutdown().await;
}

#[tokio::test]
async fn incremental_history_delta_stages_pages_and_recovers_after_page_2_failure() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("sess-delta-stage")
            .with_seeded_turn("turn-1 prompt", ScriptedTurn::new().with_prose("turn-1 answer")),
    )
    .await
    .expect("starts sim");

    let sim_addr = handle
        .base_url()
        .strip_prefix("http://")
        .expect("http url")
        .to_string();
    let sim_base = handle.base_url().to_string();
    let sim_token = handle.token().to_string();

    // Proxy in front of pt-sim that splits incremental `GET /history?checkpoint=fresh&offset=N`
    // (for N > 0) into 2 pages and injects a 500 error on page 2 when `fail_page_2` is armed.
    let fail_page_2 = Arc::new(AtomicBool::new(true));
    let staged_tail: Arc<std::sync::Mutex<Option<serde_json::Value>>> =
        Arc::new(std::sync::Mutex::new(None));

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind proxy");
    let proxy_addr = listener.local_addr().expect("proxy addr");
    let fail_flag = fail_page_2.clone();
    let tail_store = staged_tail.clone();
    let proxy_task = tokio::spawn(async move {
        let http = reqwest::Client::new();
        loop {
            let Ok((mut client_stream, _)) = listener.accept().await else {
                break;
            };
            let sim_addr = sim_addr.clone();
            let sim_base = sim_base.clone();
            let sim_token = sim_token.clone();
            let fail_flag = fail_flag.clone();
            let tail_store = tail_store.clone();
            let http = http.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = match client_stream.read(&mut buf).await {
                    Ok(n) if n > 0 => n,
                    _ => return,
                };
                let req_text = String::from_utf8_lossy(&buf[..n]);
                let request_line = req_text.lines().next().unwrap_or("");
                let mut parts = request_line.split_whitespace();
                let method = parts.next().unwrap_or("GET");
                let target = parts.next().unwrap_or("/");

                // Intercept incremental history fetches (offset > 0) and page-2 continuations.
                if method == "GET" && target.starts_with("/history?") && target.contains("checkpoint=") {
                    if target.contains("checkpoint=injected-page-2") {
                        if fail_flag.swap(false, Ordering::SeqCst) {
                            let body = r#"{"code":"internal_error","message":"injected page 2 failure"}"#;
                            let resp = format!(
                                "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = client_stream.write_all(resp.as_bytes()).await;
                            let _ = client_stream.shutdown().await;
                            return;
                        }
                        let page2 = tail_store
                            .lock()
                            .unwrap()
                            .clone()
                            .unwrap_or_else(|| json!({"items": [], "total_items": 0, "next_page": null}));
                        let body = serde_json::to_string(&page2).unwrap();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = client_stream.write_all(resp.as_bytes()).await;
                        let _ = client_stream.shutdown().await;
                        return;
                    }

                    if target.contains("checkpoint=fresh") {
                        let upstream_url = format!("{sim_base}{target}");
                        if let Ok(upstream_resp) = http
                            .get(upstream_url)
                            .bearer_auth(&sim_token)
                            .send()
                            .await
                        {
                            if let Ok(mut page) = upstream_resp.json::<serde_json::Value>().await {
                                if let Some(items) = page.get("items").and_then(|v| v.as_array()).cloned() {
                                    if items.len() >= 4 {
                                        let first = items[..3].to_vec();
                                        let rest = items[3..].to_vec();
                                        let mut page2 = page.clone();
                                        page2["items"] = serde_json::Value::Array(rest);
                                        page2["next_page"] = serde_json::Value::Null;
                                        *tail_store.lock().unwrap() = Some(page2);

                                        page["items"] = serde_json::Value::Array(first);
                                        page["next_page"] = json!("injected-page-2");
                                    }
                                }
                                let body = serde_json::to_string(&page).unwrap();
                                let resp = format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                    body.len(),
                                    body
                                );
                                let _ = client_stream.write_all(resp.as_bytes()).await;
                                let _ = client_stream.shutdown().await;
                                return;
                            }
                        }
                    }
                }

                // Transparent TCP forward for SSE (/events); for finite HTTP requests
                // forward via reqwest with `Connection: close` so keep-alive pooling
                // never bypasses proxy interception on subsequent requests.
                if target.starts_with("/events") {
                    if let Ok(mut upstream) = TcpStream::connect(&sim_addr).await {
                        if upstream.write_all(&buf[..n]).await.is_ok() {
                            let _ = tokio::io::copy_bidirectional(&mut client_stream, &mut upstream)
                                .await;
                        }
                    }
                    return;
                }
                let upstream_url = format!("{sim_base}{target}");
                let req_method = reqwest::Method::from_bytes(method.as_bytes())
                    .unwrap_or(reqwest::Method::GET);
                if let Ok(upstream_resp) = http
                    .request(req_method, upstream_url)
                    .bearer_auth(&sim_token)
                    .send()
                    .await
                {
                    let status = upstream_resp.status();
                    let content_type = upstream_resp
                        .headers()
                        .get(reqwest::header::CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("application/json")
                        .to_string();
                    let body = upstream_resp.bytes().await.unwrap_or_default();
                    let header = format!(
                        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        status.as_u16(),
                        status.canonical_reason().unwrap_or("OK"),
                        content_type,
                        body.len(),
                    );
                    let _ = client_stream.write_all(header.as_bytes()).await;
                    let _ = client_stream.write_all(&body).await;
                    let _ = client_stream.shutdown().await;
                }
            });
        }
    });

    let proxy_url = format!("http://{proxy_addr}");
    let client = Arc::new(DaemonClient::new(
        proxy_url.clone(),
        ZeroizingToken::new(handle.token()),
    ));

    // Part A: Direct SessionSubscriber::fetch_history_delta stages page 1 and does not
    // advance history_seen / known_history_count when page 2 fails.
    let subscriber = SessionSubscriber::new(client.clone(), metadata_for(&handle));
    subscriber
        .load_baseline(SnapshotReplaceReason::Initial)
        .await
        .expect("initial baseline");
    assert_eq!(subscriber.known_history_count(), 2);

    handle.controller().run_scripted_turn(
        ScriptedTurn::new()
            .with_user_prompt("turn-2 prompt")
            .with_prose("turn-2 answer"),
    );

    let err = subscriber
        .fetch_history_delta()
        .await
        .expect_err("page 2 failure must propagate");
    assert!(
        matches!(err, ClientError::Http { status: 500, .. }),
        "expected HTTP 500 error, got: {err:?}"
    );
    assert_eq!(
        subscriber.known_history_count(),
        2,
        "page 1 must not mutate reducer history count when page 2 fails"
    );
    assert!(
        subscriber
            .last_history_delta_error()
            .as_deref()
            .is_some_and(|msg| msg.contains("injected page 2 failure")),
        "inspectable diagnostic must be retained"
    );
    assert!(
        matches!(
            subscriber.take_resync_request(),
            Some((_, SnapshotReplaceReason::Resync))
        ),
        "failed incremental fetch must schedule resync"
    );

    // Retry now succeeds and delivers BOTH page 1 and page 2 together.
    let events = subscriber
        .fetch_history_delta()
        .await
        .expect("retry after page 2 recovery should succeed");
    assert!(!events.is_empty());
    assert_eq!(subscriber.known_history_count(), 5);
    let snap = subscriber.snapshot();
    let texts: Vec<String> = snap
        .transcript
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::Turn(t) => Some(format!(
                "{} | {}",
                t.user_prompt.as_ref().map(|p| p.text.as_str()).unwrap_or(""),
                t.final_answer_markdown.as_deref().unwrap_or("")
            )),
            _ => None,
        })
        .collect();
    assert!(
        texts.iter().any(|t| t.contains("turn-2 prompt") && t.contains("turn-2 answer")),
        "both page 1 (user prompt) and page 2 (assistant answer) must be present: {texts:?}"
    );

    // Part B: Background subscription recovers via resync when page 2 fails on HistoryAppended.
    let mut sub = start_subscription(
        client,
        metadata_for(&handle),
        SessionSubscriberConfig {
            reconnect_delay_ms: 20,
            ..SessionSubscriberConfig::default()
        },
    )
    .await
    .expect("start subscription");
    let _ = sub.drain_events();

    fail_page_2.store(true, Ordering::SeqCst);
    handle.controller().run_scripted_turn(
        ScriptedTurn::new()
            .with_user_prompt("turn-3 prompt")
            .with_prose("turn-3 answer"),
    );

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut saw_resync = false;
    while Instant::now() < deadline {
        if let Ok(Some(event)) = tokio::time::timeout(Duration::from_millis(200), sub.next_event()).await {
            if matches!(
                event,
                BridgeEvent::SessionSnapshotReplaced {
                    reason: SnapshotReplaceReason::Resync,
                    ..
                }
            ) {
                saw_resync = true;
                break;
            }
        }
    }
    assert!(
        saw_resync,
        "subscription must recover via Resync when incremental history page 2 fails"
    );
    assert!(
        sub.last_history_delta_error()
            .as_deref()
            .is_some_and(|msg| msg.contains("injected page 2 failure")),
        "subscription must retain inspectable diagnostic across resync"
    );
    let recovered = sub.snapshot();
    let recovered_texts: Vec<String> = recovered
        .transcript
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::Turn(t) => Some(format!(
                "{} | {}",
                t.user_prompt.as_ref().map(|p| p.text.as_str()).unwrap_or(""),
                t.final_answer_markdown.as_deref().unwrap_or("")
            )),
            _ => None,
        })
        .collect();
    assert!(
        recovered_texts
            .iter()
            .any(|t| t.contains("turn-3 prompt") && t.contains("turn-3 answer")),
        "resync recovery must deliver all items including page 1 and page 2: {recovered_texts:?}"
    );

    sub.shutdown().await;
    proxy_task.abort();
    handle.shutdown().await;
}

#[tokio::test]
async fn stalled_http_responses_and_sse_connect_time_out_cleanly() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    // 1. Server that accepts connections and stalls before sending headers.
    let stall_headers_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let stall_headers_addr = stall_headers_listener.local_addr().unwrap();
    let t1 = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = stall_headers_listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf).await;
                tokio::time::sleep(Duration::from_secs(30)).await;
            });
        }
    });

    // 2. Server that sends 200 OK headers immediately, then stalls mid-body.
    let stall_body_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let stall_body_addr = stall_body_listener.local_addr().unwrap();
    let t2 = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = stall_body_listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf).await;
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{\"partial\":")
                    .await;
                tokio::time::sleep(Duration::from_secs(30)).await;
            });
        }
    });

    // 3. SSE server that sends headers immediately, then stays idle longer than
    // `stream_connect_timeout` before emitting a frame.
    let slow_sse_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let slow_sse_addr = slow_sse_listener.local_addr().unwrap();
    let t3 = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = slow_sse_listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf).await;
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n\r\n")
                    .await;
                tokio::time::sleep(Duration::from_millis(180)).await;
                let frame = "data: {\"seq\":1,\"emitted_at\":\"2026-01-01T00:00:00Z\",\"session_id\":\"sess-1\",\"event\":{\"type\":\"session_state_changed\",\"domains\":[\"state\"]}}\n\n";
                let _ = stream.write_all(frame.as_bytes()).await;
                tokio::time::sleep(Duration::from_secs(5)).await;
            });
        }
    });

    let headers_client = DaemonClient::new(
        format!("http://{stall_headers_addr}"),
        ZeroizingToken::new("tok".to_string()),
    )
    .with_request_timeout(Duration::from_millis(80))
    .with_stream_connect_timeout(Duration::from_millis(80));

    let started = Instant::now();
    let err = headers_client
        .get_health()
        .await
        .expect_err("stalled headers must time out");
    assert!(started.elapsed() < Duration::from_secs(2));
    assert!(
        matches!(err, ClientError::Transport(ref msg) if msg.contains("timed out")),
        "expected timeout transport error, got: {err:?}"
    );

    let sse_started = Instant::now();
    let sse_err = match headers_client.open_daemon_event_stream().await {
        Ok(_) => panic!("stalled SSE headers must time out"),
        Err(err) => err,
    };
    assert!(sse_started.elapsed() < Duration::from_secs(2));
    assert!(
        matches!(sse_err, ClientError::Transport(ref msg) if msg.contains("timed out")),
        "expected SSE timeout transport error, got: {sse_err:?}"
    );

    let body_client = DaemonClient::new(
        format!("http://{stall_body_addr}"),
        ZeroizingToken::new("tok".to_string()),
    )
    .with_request_timeout(Duration::from_millis(80));

    let body_started = Instant::now();
    let body_err = body_client
        .get_health()
        .await
        .expect_err("stalled HTTP body must time out");
    assert!(body_started.elapsed() < Duration::from_secs(2));
    assert!(
        matches!(body_err, ClientError::Transport(ref msg) if msg.contains("timed out")),
        "expected body timeout transport error, got: {body_err:?}"
    );

    // Long-lived SSE body reads must NOT be killed by `stream_connect_timeout`.
    let slow_sse_client = DaemonClient::new(
        format!("http://{slow_sse_addr}"),
        ZeroizingToken::new("tok".to_string()),
    )
    .with_request_timeout(Duration::from_millis(80))
    .with_stream_connect_timeout(Duration::from_millis(80));

    let mut sse = slow_sse_client
        .open_daemon_event_stream()
        .await
        .expect("SSE headers arrive immediately");
    let frame = tokio::time::timeout(Duration::from_secs(2), sse.next_frame())
        .await
        .expect("delayed SSE frame should arrive")
        .expect("SSE frame should decode")
        .expect("SSE stream should yield frame");
    assert!(matches!(frame, pt_client::WireFrame::Decoded(_)));

    t1.abort();
    t2.abort();
    t3.abort();
}

#[tokio::test]
async fn incremental_projected_history_cursor_avoids_refetching_from_offset_zero() {
    use pt_sim::{ScriptedDiffPreview, ScriptedDiffPreviewLine};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    let preview_a = ScriptedDiffPreview::new("Write a.rs", "a.rs")
        .with_lines(vec![ScriptedDiffPreviewLine::Added("fn a() {}".to_string())]);
    let handle = SimDaemon::start(
        SimConfig::default()
            .with_session_id("sess-proj-cursor")
            .with_seeded_turn(
                "create a.rs",
                ScriptedTurn::new()
                    .with_tool_call(ScriptedToolCall::file_write(
                        "a.rs",
                        "fn a() {}",
                        "/tmp/pt-client-test-project/a.rs",
                        preview_a,
                    ))
                    .with_final_prose("Created a.rs"),
            ),
    )
    .await
    .expect("starts sim");

    let sim_addr = handle
        .base_url()
        .strip_prefix("http://")
        .expect("http url")
        .to_string();
    let sim_base = handle.base_url().to_string();
    let sim_token = handle.token().to_string();
    let recorded_projected_offsets: Arc<std::sync::Mutex<Vec<u64>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind proxy");
    let proxy_addr = listener.local_addr().expect("proxy addr");
    let offsets_log = recorded_projected_offsets.clone();
    let proxy_task = tokio::spawn(async move {
        let http = reqwest::Client::new();
        loop {
            let Ok((mut client_stream, _)) = listener.accept().await else {
                break;
            };
            let sim_addr = sim_addr.clone();
            let sim_base = sim_base.clone();
            let sim_token = sim_token.clone();
            let offsets_log = offsets_log.clone();
            let http = http.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = match client_stream.read(&mut buf).await {
                    Ok(n) if n > 0 => n,
                    _ => return,
                };
                let req_text = String::from_utf8_lossy(&buf[..n]);
                let mut parts = req_text.lines().next().unwrap_or("").split_whitespace();
                let method = parts.next().unwrap_or("GET");
                let target = parts.next().unwrap_or("/");
                // Record projected-history requests (`GET /history` WITHOUT `checkpoint=`).
                if target.starts_with("/history") && !target.contains("checkpoint=") {
                    let offset = target
                        .split('?')
                        .nth(1)
                        .and_then(|q| {
                            q.split('&').find_map(|pair| {
                                pair.strip_prefix("offset=")
                                    .and_then(|v| v.parse::<u64>().ok())
                            })
                        })
                        .unwrap_or(0);
                    offsets_log.lock().unwrap().push(offset);
                }
                if target.starts_with("/events") {
                    if let Ok(mut upstream) = TcpStream::connect(&sim_addr).await {
                        if upstream.write_all(&buf[..n]).await.is_ok() {
                            let _ = tokio::io::copy_bidirectional(&mut client_stream, &mut upstream)
                                .await;
                        }
                    }
                    return;
                }
                let upstream_url = format!("{sim_base}{target}");
                let req_method = reqwest::Method::from_bytes(method.as_bytes())
                    .unwrap_or(reqwest::Method::GET);
                if let Ok(upstream_resp) = http
                    .request(req_method, upstream_url)
                    .bearer_auth(&sim_token)
                    .send()
                    .await
                {
                    let status = upstream_resp.status();
                    let content_type = upstream_resp
                        .headers()
                        .get(reqwest::header::CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("application/json")
                        .to_string();
                    let body = upstream_resp.bytes().await.unwrap_or_default();
                    let header = format!(
                        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        status.as_u16(),
                        status.canonical_reason().unwrap_or("OK"),
                        content_type,
                        body.len(),
                    );
                    let _ = client_stream.write_all(header.as_bytes()).await;
                    let _ = client_stream.write_all(&body).await;
                    let _ = client_stream.shutdown().await;
                }
            });
        }
    });

    let client = Arc::new(DaemonClient::new(
        format!("http://{proxy_addr}"),
        ZeroizingToken::new(handle.token()),
    ));
    let subscriber = SessionSubscriber::new(client, metadata_for(&handle));

    // 1. Baseline fetches projected history from offset 0 and advances the cursor.
    subscriber
        .load_baseline(SnapshotReplaceReason::Initial)
        .await
        .expect("baseline");
    let cursor_after_baseline = subscriber.projected_history_cursor();
    assert!(
        cursor_after_baseline > 0,
        "baseline with tool result must advance projected_history_cursor"
    );
    assert_eq!(
        *recorded_projected_offsets.lock().unwrap(),
        vec![0],
        "baseline should fetch projected history starting at offset 0"
    );

    // 2. Subsequent incremental tool result must fetch from `cursor_after_baseline`, NOT 0.
    recorded_projected_offsets.lock().unwrap().clear();
    let preview_b = ScriptedDiffPreview::new("Write b.rs", "b.rs")
        .with_lines(vec![ScriptedDiffPreviewLine::Added("fn b() {}".to_string())]);
    handle.controller().run_scripted_turn(
        ScriptedTurn::new()
            .with_user_prompt("create b.rs")
            .with_tool_call(ScriptedToolCall::file_write(
                "b.rs",
                "fn b() {}",
                "/tmp/pt-client-test-project/b.rs",
                preview_b,
            ))
            .with_final_prose("Created b.rs"),
    );
    subscriber
        .fetch_history_delta()
        .await
        .expect("incremental delta 1");
    let offsets_delta_1 = recorded_projected_offsets.lock().unwrap().clone();
    assert_eq!(
        offsets_delta_1,
        vec![cursor_after_baseline],
        "incremental tool result must fetch projected history from saved cursor, not 0"
    );
    let cursor_after_delta_1 = subscriber.projected_history_cursor();
    assert!(cursor_after_delta_1 > cursor_after_baseline);

    // Verify projected diff_preview metadata was applied to turn 2's evidence entry.
    let has_b_diff_preview = subscriber.evidence().iter().any(|entry| {
        entry
            .diff_preview
            .as_ref()
            .is_some_and(|dp| dp.summary == "Write b.rs")
    });
    assert!(
        has_b_diff_preview,
        "incremental projected tool metadata must still populate evidence diff_preview"
    );

    // 3. Another incremental tool result advances from `cursor_after_delta_1`, NOT 0.
    recorded_projected_offsets.lock().unwrap().clear();
    let preview_c = ScriptedDiffPreview::new("Write c.rs", "c.rs")
        .with_lines(vec![ScriptedDiffPreviewLine::Added("fn c() {}".to_string())]);
    handle.controller().run_scripted_turn(
        ScriptedTurn::new()
            .with_user_prompt("create c.rs")
            .with_tool_call(ScriptedToolCall::file_write(
                "c.rs",
                "fn c() {}",
                "/tmp/pt-client-test-project/c.rs",
                preview_c,
            ))
            .with_final_prose("Created c.rs"),
    );
    subscriber
        .fetch_history_delta()
        .await
        .expect("incremental delta 2");
    assert_eq!(
        *recorded_projected_offsets.lock().unwrap(),
        vec![cursor_after_delta_1],
        "second incremental tool result must fetch from updated cursor, not 0"
    );
    assert!(subscriber.projected_history_cursor() > cursor_after_delta_1);

    // 4. Rewind (`HistoryRewritten`) invalidates the cursor back to 0.
    let _ = subscriber.ingest_sync_record(
        &pt_wire::SyncRecordV1 {
            revision: "999".to_string(),
            emitted_at: "2026-01-01T00:00:00Z".to_string(),
            lineage: "lin-1".to_string(),
            record: SyncRecordKindV1::HistoryRewritten(HistoryRewrittenSyncRecord {
                reason: "rewind".to_string(),
                unknown_fields: BTreeMap::new(),
            }),
            unknown_fields: BTreeMap::new(),
        },
        &[],
    );
    assert_eq!(
        subscriber.projected_history_cursor(),
        0,
        "rewind must invalidate projected_history_cursor"
    );

    proxy_task.abort();
    handle.shutdown().await;
}

#[tokio::test]
async fn live_jobs_refresh_decode_failure_surfaces_diagnostic_retains_jobs_and_recovers() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    let handle = SimDaemon::start(SimConfig::default().with_session_id("sess-jobs-live-diag"))
        .await
        .expect("starts sim");
    handle
        .controller()
        .add_job("job-initial", "shell", "running", "initial output");

    let sim_addr = handle.base_url().trim_start_matches("http://").to_string();
    let sim_base = handle.base_url().to_string();
    let sim_token = handle.token().to_string();
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind proxy");
    let proxy_addr = listener.local_addr().expect("proxy addr");

    // 0 = forward to sim, 1 = return malformed /jobs JSON
    let jobs_mode = Arc::new(AtomicUsize::new(0));
    let malformed_hits = Arc::new(AtomicUsize::new(0));
    let jobs_mode_srv = jobs_mode.clone();
    let malformed_hits_srv = malformed_hits.clone();

    let proxy_task = tokio::spawn(async move {
        let http = reqwest::Client::new();
        loop {
            let Ok((mut client_stream, _)) = listener.accept().await else {
                break;
            };
            let sim_addr = sim_addr.clone();
            let sim_base = sim_base.clone();
            let sim_token = sim_token.clone();
            let jobs_mode = jobs_mode_srv.clone();
            let malformed_hits = malformed_hits_srv.clone();
            let http = http.clone();
            tokio::spawn(async move {
                let mut header_buf = Vec::new();
                let mut byte = [0u8; 1];
                while header_buf.len() < 16384 {
                    match client_stream.read(&mut byte).await {
                        Ok(0) | Err(_) => return,
                        Ok(_) => {
                            header_buf.push(byte[0]);
                            if header_buf.ends_with(b"\r\n\r\n") {
                                break;
                            }
                        }
                    }
                }
                let req_head = String::from_utf8_lossy(&header_buf);
                let first_line = req_head.lines().next().unwrap_or("");
                if first_line.starts_with("GET /jobs ") {
                    let body = if jobs_mode.load(Ordering::SeqCst) == 1 {
                        malformed_hits.fetch_add(1, Ordering::SeqCst);
                        r#"[{"handle":"job-broken","status":123}]"#.to_string()
                    } else {
                        match http
                            .get(format!("{sim_base}/jobs"))
                            .bearer_auth(&sim_token)
                            .send()
                            .await
                        {
                            Ok(resp) => resp.text().await.unwrap_or_else(|_| "[]".to_string()),
                            Err(_) => return,
                        }
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = client_stream.write_all(resp.as_bytes()).await;
                    let _ = client_stream.shutdown().await;
                    return;
                }

                // Force non-SSE requests to close so reqwest does not reuse a tunneled
                // connection for subsequent GET /jobs requests.
                let is_sse = first_line.starts_with("GET /events");
                let outbound_head = if is_sse {
                    header_buf
                } else {
                    let mut patched = req_head.trim_end_matches("\r\n\r\n").to_string();
                    patched.push_str("\r\nConnection: close\r\n\r\n");
                    patched.into_bytes()
                };
                let Ok(mut upstream) = TcpStream::connect(&sim_addr).await else {
                    return;
                };
                if upstream.write_all(&outbound_head).await.is_err() {
                    return;
                }
                let _ = tokio::io::copy_bidirectional(&mut client_stream, &mut upstream).await;
            });
        }
    });

    let client = Arc::new(DaemonClient::new(
        format!("http://{proxy_addr}"),
        ZeroizingToken::new(handle.token()),
    ));
    let mut sub = start_subscription(
        client,
        metadata_for(&handle),
        SessionSubscriberConfig {
            reconnect_delay_ms: 20,
            ..SessionSubscriberConfig::default()
        },
    )
    .await
    .expect("start subscription");
    let _ = sub.drain_events();

    let initial_jobs = sub.snapshot().attached.jobs;
    assert_eq!(initial_jobs.len(), 1);
    assert_eq!(initial_jobs[0].handle, "job-initial");

    // Flip /jobs to malformed and emit a jobs-change notification.
    jobs_mode.store(1, Ordering::SeqCst);
    handle
        .controller()
        .add_job("job-second", "shell", "completed", "done");

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut saw_decode_diag = false;
    let mut saw_header_update = false;
    while Instant::now() < deadline && !(saw_decode_diag && saw_header_update) {
        if let Ok(Some(event)) =
            tokio::time::timeout(Duration::from_millis(200), sub.next_event()).await
        {
            match event {
                BridgeEvent::SessionUnknownWire { diagnostic, .. }
                    if diagnostic.reason == pt_wire::UnknownWireReason::DecodeError
                        && diagnostic.wire_type.as_deref() == Some("jobs") =>
                {
                    saw_decode_diag = true;
                }
                BridgeEvent::SessionHeaderUpdated { .. } => {
                    if sub
                        .summary()
                        .activity
                        .discreet_error
                        .as_deref()
                        .is_some_and(|e| e.contains("jobs refresh failed"))
                    {
                        saw_header_update = true;
                    }
                }
                _ => {}
            }
        }
    }
    assert!(
        saw_decode_diag,
        "malformed /jobs live refresh must emit UnknownWireDiagnostic(DecodeError)"
    );
    assert!(
        saw_header_update,
        "malformed /jobs live refresh must surface discreet_error in summary activity"
    );

    // Last valid jobs snapshot must be retained.
    let retained_jobs = sub.snapshot().attached.jobs;
    assert_eq!(retained_jobs.len(), 1);
    assert_eq!(retained_jobs[0].handle, "job-initial");

    // Persistent decode error must NOT trigger tight retry loops.
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        malformed_hits.load(Ordering::SeqCst),
        1,
        "persistent /jobs decode error must not loop retries"
    );

    // Triggering a resync while /jobs is still malformed must surface a diagnostic cleanly
    // instead of looping forever in do_resync.
    sub.request_resync(SnapshotReplaceReason::Resync);
    let resync_deadline = Instant::now() + Duration::from_secs(3);
    let mut saw_resync_decode_err = false;
    while Instant::now() < resync_deadline && !saw_resync_decode_err {
        if let Ok(Some(event)) =
            tokio::time::timeout(Duration::from_millis(200), sub.next_event()).await
        {
            if matches!(event, BridgeEvent::SessionHeaderUpdated { .. })
                && sub
                    .summary()
                    .activity
                    .discreet_error
                    .as_deref()
                    .is_some_and(|e| e.contains("resync decode failed"))
            {
                saw_resync_decode_err = true;
            }
        }
    }
    assert!(
        saw_resync_decode_err,
        "do_resync must surface persistent /jobs decode error instead of looping forever"
    );
    assert_eq!(
        sub.snapshot().attached.jobs[0].handle, "job-initial",
        "retained jobs must survive failed resync"
    );

    // Restore valid /jobs and emit a new jobs-change notification -> recovery!
    jobs_mode.store(0, Ordering::SeqCst);
    handle
        .controller()
        .add_job("job-third", "shell", "running", "recovered");

    let recover_deadline = Instant::now() + Duration::from_secs(5);
    let mut recovered = false;
    while Instant::now() < recover_deadline {
        if let Ok(Some(event)) =
            tokio::time::timeout(Duration::from_millis(200), sub.next_event()).await
        {
            match event {
                BridgeEvent::SessionAttachedUpdated { attached, .. }
                    if attached.jobs.iter().any(|j| j.handle == "job-third") =>
                {
                    recovered = true;
                    break;
                }
                BridgeEvent::SessionSnapshotReplaced { snapshot, .. }
                    if snapshot.attached.jobs.iter().any(|j| j.handle == "job-third") =>
                {
                    recovered = true;
                    break;
                }
                _ => {}
            }
        }
    }
    assert!(
        recovered,
        "subscription must recover and update jobs once /jobs returns valid data"
    );
    assert_eq!(sub.snapshot().attached.jobs.len(), 3);

    sub.shutdown().await;
    proxy_task.abort();
    handle.shutdown().await;
}

#[tokio::test]
async fn single_flight_delta_fetch_and_history_appended_burst_coalescing() {
    let cfg = SimConfig::new()
        .with_history_page_item_limit(2)
        .with_seeded_turn("prompt 1", ScriptedTurn::new().with_prose("answer 1"));
    let handle = pt_sim::SimDaemon::start(cfg).await.expect("sim");
    let sub = start_sub(&handle, SessionSubscriberConfig::default()).await;
    let subscriber = sub.subscriber().clone();

    for idx in 2..=4 {
        handle.controller().run_scripted_turn(
            ScriptedTurn::new()
                .with_user_prompt(format!("prompt {idx}"))
                .with_prose(format!("answer {idx}")),
        );
    }

    let (r1, r2) = tokio::join!(
        subscriber.fetch_history_delta(),
        subscriber.fetch_history_delta()
    );
    r1.expect("first single-flight delta fetch");
    r2.expect("second single-flight delta fetch");

    let snap = subscriber.snapshot();
    let prompts: Vec<&str> = snap
        .transcript
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::Turn(t) => t.user_prompt.as_ref().map(|p| p.text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(
        prompts,
        vec!["prompt 1", "prompt 2", "prompt 3", "prompt 4"],
        "all 4 turns must be present without duplication"
    );

    sub.shutdown().await;
    handle.shutdown().await;
}

#[tokio::test]
async fn history_rewritten_with_malformed_jobs_preserves_resync_and_recovers() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    let cfg = SimConfig::new()
        .with_seeded_turn(
            "turn 1 kept",
            ScriptedTurn::new().with_prose("answer 1 kept"),
        )
        .with_seeded_turn(
            "turn 2 rewound",
            ScriptedTurn::new().with_prose("answer 2 rewound"),
        );
    let handle = pt_sim::SimDaemon::start(cfg).await.expect("sim");

    let sim_addr = handle.base_url().trim_start_matches("http://").to_string();
    let sim_base = handle.base_url().to_string();
    let sim_token = handle.token().to_string();
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind proxy");
    let proxy_addr = listener.local_addr().expect("proxy addr");

    // 0 = forward to sim, 1 = return malformed /jobs JSON
    let jobs_mode = Arc::new(AtomicUsize::new(0));
    let jobs_mode_srv = jobs_mode.clone();

    let proxy_task = tokio::spawn(async move {
        let http = reqwest::Client::new();
        loop {
            let Ok((mut client_stream, _)) = listener.accept().await else {
                break;
            };
            let sim_addr = sim_addr.clone();
            let sim_base = sim_base.clone();
            let sim_token = sim_token.clone();
            let jobs_mode = jobs_mode_srv.clone();
            let http = http.clone();
            tokio::spawn(async move {
                let mut header_buf = Vec::new();
                let mut byte = [0u8; 1];
                while header_buf.len() < 16384 {
                    match client_stream.read(&mut byte).await {
                        Ok(0) | Err(_) => return,
                        Ok(_) => {
                            header_buf.push(byte[0]);
                            if header_buf.ends_with(b"\r\n\r\n") {
                                break;
                            }
                        }
                    }
                }
                let req_head = String::from_utf8_lossy(&header_buf);
                let first_line = req_head.lines().next().unwrap_or("");
                if first_line.starts_with("GET /jobs ") {
                    let body = if jobs_mode.load(Ordering::SeqCst) == 1 {
                        r#"[{"handle":"job-broken","status":123}]"#.to_string()
                    } else {
                        match http
                            .get(format!("{sim_base}/jobs"))
                            .bearer_auth(&sim_token)
                            .send()
                            .await
                        {
                            Ok(resp) => resp.text().await.unwrap_or_else(|_| "[]".to_string()),
                            Err(_) => return,
                        }
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = client_stream.write_all(resp.as_bytes()).await;
                    let _ = client_stream.shutdown().await;
                    return;
                }

                let is_sse = first_line.starts_with("GET /events");
                let outbound_head = if is_sse {
                    header_buf
                } else {
                    let mut patched = req_head.trim_end_matches("\r\n\r\n").to_string();
                    patched.push_str("\r\nConnection: close\r\n\r\n");
                    patched.into_bytes()
                };
                let Ok(mut upstream) = TcpStream::connect(&sim_addr).await else {
                    return;
                };
                if upstream.write_all(&outbound_head).await.is_err() {
                    return;
                }
                let _ = tokio::io::copy_bidirectional(&mut client_stream, &mut upstream).await;
            });
        }
    });

    let client = Arc::new(DaemonClient::new(
        format!("http://{proxy_addr}"),
        ZeroizingToken::new(handle.token()),
    ));
    let mut sub = start_subscription(
        client.clone(),
        metadata_for(&handle),
        SessionSubscriberConfig {
            reconnect_delay_ms: 25,
            ..SessionSubscriberConfig::default()
        },
    )
    .await
    .expect("start subscription");
    let _ = sub.drain_events();

    let initial_turns: Vec<String> = sub
        .snapshot()
        .transcript
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::Turn(t) => t.user_prompt.as_ref().map(|p| p.text.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(initial_turns, vec!["turn 1 kept", "turn 2 rewound"]);

    // Fetch current history and prepare the rewound history (keep only turn 1's 2 items).
    let full_history = client_for(&handle)
        .get_history(Some("fresh"), None, Some(100))
        .await
        .expect("fetch history");
    assert!(full_history.value.items.len() >= 4);
    let rewound_history = full_history.value.items[..2].to_vec();

    // Break /jobs so the resync triggered by HistoryRewritten fails with ClientError::Decode.
    jobs_mode.store(1, Ordering::SeqCst);
    let controller = handle.controller();
    controller.set_history(rewound_history);
    controller.emit_sync_record(SyncRecordKindV1::HistoryRewritten(
        HistoryRewrittenSyncRecord {
            reason: "rewind".to_string(),
            unknown_fields: BTreeMap::new(),
        },
    ));
    // Also emit an incremental post-rewind sync record while /jobs is still malformed.
    controller.emit_sync_record(SyncRecordKindV1::PromptAccepted(
        pt_wire::PromptAcceptedSyncRecord {
            prompt_id: "post-rewind-incremental".to_string(),
            unknown_fields: BTreeMap::new(),
        },
    ));

    // Wait for resync decode error to be surfaced.
    let err_deadline = Instant::now() + Duration::from_secs(3);
    let mut saw_resync_decode_err = false;
    while Instant::now() < err_deadline && !saw_resync_decode_err {
        if let Ok(Some(event)) =
            tokio::time::timeout(Duration::from_millis(200), sub.next_event()).await
        {
            if matches!(event, BridgeEvent::SessionHeaderUpdated { .. })
                && sub
                    .summary()
                    .activity
                    .discreet_error
                    .as_deref()
                    .is_some_and(|e| e.contains("resync decode failed"))
            {
                saw_resync_decode_err = true;
            }
        }
    }
    assert!(
        saw_resync_decode_err,
        "failed rewind resync must surface resync decode diagnostic"
    );

    // Wait briefly to confirm incremental post-rewind events are NOT applied on top of stale state.
    tokio::time::sleep(Duration::from_millis(120)).await;
    let stale_turns: Vec<String> = sub
        .snapshot()
        .transcript
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::Turn(t) => t.user_prompt.as_ref().map(|p| p.text.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(
        stale_turns,
        vec!["turn 1 kept", "turn 2 rewound"],
        "previous snapshot must be retained untouched without applying incremental post-rewind events on top"
    );

    // Restore valid /jobs -> bounded backoff retry must install the post-rewind baseline.
    jobs_mode.store(0, Ordering::SeqCst);
    let recover_deadline = Instant::now() + Duration::from_secs(5);
    let mut recovered_rewind = false;
    while Instant::now() < recover_deadline {
        if let Ok(Some(event)) =
            tokio::time::timeout(Duration::from_millis(200), sub.next_event()).await
        {
            if let BridgeEvent::SessionSnapshotReplaced {
                reason: SnapshotReplaceReason::Rewind,
                ..
            } = event
            {
                recovered_rewind = true;
                break;
            }
        }
    }
    assert!(
        recovered_rewind,
        "subscription must install post-rewind baseline once /jobs recovers"
    );

    let final_turns: Vec<String> = sub
        .snapshot()
        .transcript
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::Turn(t) => t.user_prompt.as_ref().map(|p| p.text.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(
        final_turns,
        vec!["turn 1 kept"],
        "post-rewind transcript must replace stale pre-rewind turns"
    );

    sub.shutdown().await;
    proxy_task.abort();
    handle.shutdown().await;
}


#[tokio::test]
async fn fetch_history_tail_paginates_across_multiple_pages_and_retries_410() {
    let config = SimConfig::new()
        .with_history_page_item_limit(2)
        .with_seeded_turn("turn 1", ScriptedTurn::new().with_final_prose("ans 1"))
        .with_seeded_turn("turn 2", ScriptedTurn::new().with_final_prose("ans 2"))
        .with_seeded_turn("turn 3", ScriptedTurn::new().with_final_prose("ans 3"));
    let handle = SimDaemon::start(config).await.expect("start sim");
    let client = DaemonClient::new(
        handle.base_url(),
        pt_client::ZeroizingToken::new(handle.token().to_string()),
    );

    // Fetch full history across multiple signed next_page hops (2 items per page).
    let full_tail = pt_client::fetch_history_tail(&client, 20)
        .await
        .expect("fetch full tail");
    assert!(full_tail.is_complete());
    assert!(full_tail.pages.len() >= 3);
    let total = full_tail.item_count() as u64;
    assert_eq!(full_tail.total_items, Some(total));

    // Expire the next continuation token with HTTP 410 checkpoint_expired;
    // fetch_history_tail must restart from checkpoint=fresh and still succeed.
    handle.controller().expire_next_history_continuations(1);
    let retried_tail = pt_client::fetch_history_tail(&client, 20)
        .await
        .expect("fetch should retry from fresh after 410 checkpoint_expired");
    assert!(retried_tail.is_complete());
    assert_eq!(retried_tail.item_count() as u64, total);
    let full_indices: Vec<u64> = full_tail.items().map(|i| i.raw_index).collect();
    let retried_indices: Vec<u64> = retried_tail.items().map(|i| i.raw_index).collect();
    assert_eq!(retried_indices, full_indices);

    handle.shutdown().await;
}

#[tokio::test]
async fn subscribed_pending_outcome_retries_history_without_further_sse_frames() {
    let handle = start_sim("0simpendingretry").await;
    let client = client_for(&handle);
    let config = SessionSubscriberConfig {
        reconnect_delay_ms: 25,
        ..SessionSubscriberConfig::default()
    };
    let sub = start_sub(&handle, config).await;
    let controller = handle.controller();

    // Start a turn without emitting a turn outcome so it remains in-flight.
    let run = controller.run_scripted_turn(
        ScriptedTurn::default()
            .with_prose("Working on outcome retry...")
            .without_turn_outcome()
            .leave_open(),
    );
    let prompt_id = run.prompt_id.clone();

    wait_for_summary(
        &sub,
        |summary| summary.activity.turn_in_flight,
        "turn in flight",
    )
    .await;

    // Emit SessionIdle BEFORE the history outcome is visible.
    controller.emit_daemon_event(
        serde_json::from_value(json!({
            "type": "session_idle",
            "prompt_id": prompt_id,
        }))
        .expect("session_idle event"),
    );

    let pending_deadline = Instant::now() + Duration::from_secs(5);
    while !sub.subscriber().is_outcome_pending() {
        assert!(
            Instant::now() < pending_deadline,
            "timed out waiting for pending outcome after SessionIdle"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(sub.summary().activity.turn_in_flight);
    assert!(!sub.summary().activity.unread_completion);

    // Wait briefly so at least one retry observes history without the outcome yet.
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert!(sub.subscriber().is_outcome_pending());
    assert!(sub.summary().activity.turn_in_flight);

    // Append TurnOutcomeV1 directly to /history WITHOUT emitting any further SSE frame.
    let mut history_items = client
        .get_history(Some("fresh"), None, Some(500))
        .await
        .expect("fetch current history")
        .value
        .items;
    let next_index = history_items
        .last()
        .map(|item| item.raw_index + 1)
        .unwrap_or(0);
    let outcome_item = pt_wire::PublicHistoryItemV1 {
        raw_index: next_index,
        lineage: "main".into(),
        attribution: pt_wire::PublicAttributionV1 {
            facet: None,
            model: None,
            provenance: "assistant".into(),
            secret_coverage: "none".into(),
            unknown_fields: BTreeMap::new(),
        },
        prompt_id: Some(prompt_id.clone()),
        emitted_at: Some("2099-01-01T00:00:05Z".into()),
        body: pt_wire::PublicHistoryBodyV1::TurnOutcomeV1(pt_wire::PublicTurnOutcomeBodyV1 {
            prompt_id: prompt_id.clone(),
            outcome: "completed".into(),
            ended_at: "2099-01-01T00:00:05Z".into(),
            superseded_by: None,
            unknown_fields: BTreeMap::new(),
        }),
        unknown_fields: BTreeMap::new(),
    };
    history_items.push(outcome_item);
    controller.set_history(history_items);

    // Bounded-backoff history retry must fetch the outcome and settle the turn with no SSE frames.
    wait_for_summary(
        &sub,
        |summary| {
            !summary.activity.turn_in_flight
                && summary.activity.unread_completion
                && !summary.activity.unread_error
        },
        "pending outcome settled via bounded retry",
    )
    .await;
    assert!(!sub.subscriber().is_outcome_pending());

    sub.shutdown().await;
    handle.shutdown().await;
}

#[tokio::test]
async fn upstream_coalescing_reducer_updates_state_immediately_and_flushes_dirty_turns_before_barriers(
) {
    let handle = start_sim("0simcoalescered").await;
    let client = client_for(&handle);
    let mut reducer = pt_client::SessionReducer::new(metadata_for(&handle));
    let load_input = |m_seq: u64, a_seq: u64| {
        let client = client.clone();
        async move {
            let sync = client.get_sync().await.expect("sync");
            let post_history_sync = Some(sync.value.clone());
            pt_client::BaselineInput {
                sync,
                post_history_sync,
                state: client.get_state().await.expect("state"),
                daemon_state: client.get_daemon_state().await.expect("daemon_state"),
                history_items: Vec::new(),
                history_diagnostics: Vec::new(),
                history_truncation: None,
                projected_tool_meta: Default::default(),
                jobs: Vec::new(),
                jobs_diagnostics: Vec::new(),
                permission_monitor: None,
                notification_autodrain: None,
                monitor_seq_before: m_seq,
                autodrain_seq_before: a_seq,
            }
        }
    };
    let (m_seq, a_seq) = reducer.setting_event_seqs();
    let initial =
        reducer.replace_baseline(load_input(m_seq, a_seq).await, SnapshotReplaceReason::Initial);
    assert!(matches!(
        initial.as_slice(),
        [BridgeEvent::SessionSnapshotReplaced { .. }]
    ));

    let make_delta = |seq: u64, prompt_id: &str, text: &str| pt_wire::DaemonEventEnvelope {
        seq: Some(seq),
        emitted_at: "2026-12-24T09:00:00Z".to_string(),
        session_id: handle.session_id().to_string(),
        event: serde_json::from_value(json!({
            "type": "content_block_delta",
            "prompt_id": prompt_id,
            "block_index": 0,
            "delta": { "type": "text", "text": text }
        }))
        .expect("delta event"),
        unknown_fields: BTreeMap::new(),
    };

    // 1. Rapid burst across two turns: state updates immediately, zero eager SessionTurnDeltas.
    for i in 0..10 {
        let evs = reducer.apply_daemon_event(&make_delta(i + 1, "turn-a", &format!("a{i}-")), &[]);
        assert!(
            evs.is_empty(),
            "streaming delta must defer materialization, got {evs:?}"
        );
    }
    let evs_b = reducer.apply_daemon_event(&make_delta(11, "turn-b", "b0"), &[]);
    assert!(evs_b.is_empty());
    assert!(reducer.has_dirty_turns());

    // State is updated immediately even before flush.
    let turn_prose = |turn: &pt_bridge::TranscriptTurn| -> String {
        turn.final_answer_markdown
            .clone()
            .unwrap_or_else(|| turn.pre_answer_prose.join(""))
    };
    let snap = reducer.snapshot();
    let turn_a = snap
        .transcript
        .iter()
        .find_map(|item| match item {
            TranscriptItem::Turn(t) if t.turn_id == "turn-a" => Some(t),
            _ => None,
        })
        .expect("turn-a in snapshot");
    assert_eq!(turn_prose(turn_a), "a0-a1-a2-a3-a4-a5-a6-a7-a8-a9-");

    // Flushing materializes dirty turns once each in insertion order.
    let flushed = reducer.flush_dirty_turns();
    assert_eq!(flushed.len(), 2);
    assert!(matches!(
        &flushed[0],
        BridgeEvent::SessionTurnDelta { turn, .. } if turn.turn_id == "turn-a"
    ));
    assert!(matches!(
        &flushed[1],
        BridgeEvent::SessionTurnDelta { turn, .. } if turn.turn_id == "turn-b"
    ));
    assert!(!reducer.has_dirty_turns());

    // 2. Ordering-sensitive barrier (SessionHeaderUpdated) flushes dirty turn strictly before itself.
    assert!(reducer
        .apply_daemon_event(&make_delta(12, "turn-a", "more"), &[])
        .is_empty());
    let title_env = pt_wire::DaemonEventEnvelope {
        seq: Some(13),
        emitted_at: "2026-12-24T09:00:01Z".to_string(),
        session_id: handle.session_id().to_string(),
        event: serde_json::from_value(json!({
            "type": "session_title_changed",
            "source": "user",
            "title": "Barrier Title",
            "title_applied": true
        }))
        .expect("title event"),
        unknown_fields: BTreeMap::new(),
    };
    let barrier_events = reducer.apply_daemon_event(&title_env, &[]);
    assert_eq!(barrier_events.len(), 2);
    assert!(matches!(
        &barrier_events[0],
        BridgeEvent::SessionTurnDelta { turn, .. }
            if turn.turn_id == "turn-a" && turn_prose(turn).ends_with("more")
    ));
    assert!(matches!(
        &barrier_events[1],
        BridgeEvent::SessionHeaderUpdated { header, .. } if header.title == "Barrier Title"
    ));
    assert!(!reducer.has_dirty_turns());

    // 3. Turn outcome flushes pending dirty turn BEFORE the outcome delta.
    assert!(reducer
        .apply_daemon_event(&make_delta(14, "turn-a", "!"), &[])
        .is_empty());
    let outcome_env = pt_wire::DaemonEventEnvelope {
        seq: Some(15),
        emitted_at: "2026-12-24T09:00:02Z".to_string(),
        session_id: handle.session_id().to_string(),
        event: serde_json::from_value(json!({
            "type": "turn_outcome_v1",
            "prompt_id": "turn-a",
            "outcome": "completed",
            "ended_at": "2026-12-24T09:00:02Z"
        }))
        .expect("outcome event"),
        unknown_fields: BTreeMap::new(),
    };
    let outcome_events = reducer.apply_daemon_event(&outcome_env, &[]);
    assert_eq!(outcome_events.len(), 2);
    assert!(matches!(
        &outcome_events[0],
        BridgeEvent::SessionTurnDelta { turn, .. }
            if turn.turn_id == "turn-a"
                && matches!(turn.completion, TurnCompletionState::InProgress { .. })
    ));
    assert!(matches!(
        &outcome_events[1],
        BridgeEvent::SessionTurnDelta { turn, .. }
            if turn.turn_id == "turn-a"
                && matches!(turn.completion, TurnCompletionState::CompletedCollapsed { .. })
    ));

    // 4. Snapshot replacement flushes pending dirty turns BEFORE SessionSnapshotReplaced.
    assert!(reducer
        .apply_daemon_event(&make_delta(16, "turn-b", "-tail"), &[])
        .is_empty());
    let (m_seq, a_seq) = reducer.setting_event_seqs();
    let resync_events =
        reducer.replace_baseline(load_input(m_seq, a_seq).await, SnapshotReplaceReason::Resync);
    assert_eq!(resync_events.len(), 2);
    assert!(matches!(
        &resync_events[0],
        BridgeEvent::SessionTurnDelta { turn, .. }
            if turn.turn_id == "turn-b" && turn_prose(turn) == "b0-tail"
    ));
    assert!(matches!(
        &resync_events[1],
        BridgeEvent::SessionSnapshotReplaced {
            reason: SnapshotReplaceReason::Resync,
            ..
        }
    ));
    assert!(!reducer.has_dirty_turns());

    handle.shutdown().await;
}

#[tokio::test]
async fn upstream_coalescing_subscription_burst_coalesces_on_tick_and_flushes_before_barriers_and_shutdown(
) {
    let handle = start_sim("0simcoalescesub").await;
    let config = SessionSubscriberConfig {
        turn_delta_coalesce_interval: Duration::from_millis(80),
        ..SessionSubscriberConfig::default()
    };
    let mut sub = start_sub(&handle, config).await;
    let controller = handle.controller();

    // Drain initial SessionSnapshotReplaced.
    let initial = tokio::time::timeout(Duration::from_secs(2), sub.next_event())
        .await
        .expect("initial event")
        .expect("event present");
    assert!(matches!(
        initial,
        BridgeEvent::SessionSnapshotReplaced { .. }
    ));

    // 1. Burst of 25 deltas coalesces into a single SessionTurnDelta on the flush tick.
    let mut expected_text = String::new();
    for i in 0..25 {
        let chunk = format!("t{i} ");
        expected_text.push_str(&chunk);
        controller.emit_daemon_event(
            serde_json::from_value(json!({
                "type": "content_block_delta",
                "prompt_id": "turn-burst",
                "block_index": 0,
                "delta": { "type": "text", "text": chunk }
            }))
            .expect("delta"),
        );
    }

    // Reducer state updates immediately before the 80ms tick fires.
    let turn_prose = |turn: &pt_bridge::TranscriptTurn| -> String {
        turn.final_answer_markdown
            .clone()
            .unwrap_or_else(|| turn.pre_answer_prose.join(""))
    };
    let state_deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let text = sub.snapshot().transcript.into_iter().find_map(|item| match item {
            TranscriptItem::Turn(t) if t.turn_id == "turn-burst" => Some(turn_prose(&t)),
            _ => None,
        });
        if text.as_deref() == Some(expected_text.as_str()) {
            break;
        }
        assert!(
            Instant::now() < state_deadline,
            "timed out waiting for immediate reducer state update"
        );
        tokio::time::sleep(Duration::from_millis(2)).await;
    }

    let coalesced = tokio::time::timeout(Duration::from_secs(2), sub.next_event())
        .await
        .expect("tick flush")
        .expect("delta event");
    match coalesced {
        BridgeEvent::SessionTurnDelta { turn, .. } => {
            assert_eq!(turn.turn_id, "turn-burst");
            assert_eq!(turn_prose(&turn), expected_text);
        }
        other => panic!("expected coalesced SessionTurnDelta, got {other:?}"),
    }
    assert!(
        sub.try_recv().is_none(),
        "25 rapid deltas must coalesce into a single SessionTurnDelta"
    );

    // 2. Ordering-sensitive event flushes pending dirty turn immediately before itself.
    for i in 0..5 {
        controller.emit_daemon_event(
            serde_json::from_value(json!({
                "type": "content_block_delta",
                "prompt_id": "turn-burst",
                "block_index": 0,
                "delta": { "type": "text", "text": format!("b{i}") }
            }))
            .expect("delta"),
        );
    }
    controller.emit_daemon_event(
        serde_json::from_value(json!({
            "type": "session_title_changed",
            "source": "user",
            "title": "Ordered Title",
            "title_applied": true
        }))
        .expect("title"),
    );

    let ev1 = tokio::time::timeout(Duration::from_secs(2), sub.next_event())
        .await
        .expect("flushed delta")
        .expect("event");
    let ev2 = tokio::time::timeout(Duration::from_secs(2), sub.next_event())
        .await
        .expect("header event")
        .expect("event");
    assert!(matches!(
        ev1,
        BridgeEvent::SessionTurnDelta { turn, .. }
            if turn.turn_id == "turn-burst" && turn_prose(&turn).ends_with("b0b1b2b3b4")
    ));
    assert!(matches!(
        ev2,
        BridgeEvent::SessionHeaderUpdated { header, .. } if header.title == "Ordered Title"
    ));

    // 3. Resync flushes pending dirty turn immediately BEFORE SessionSnapshotReplaced.
    controller.emit_daemon_event(
        serde_json::from_value(json!({
            "type": "content_block_delta",
            "prompt_id": "turn-resync",
            "block_index": 0,
            "delta": { "type": "text", "text": "before-resync" }
        }))
        .expect("delta"),
    );
    let dirty_deadline = Instant::now() + Duration::from_secs(2);
    while !sub.subscriber().has_dirty_turns() {
        assert!(Instant::now() < dirty_deadline, "timed out waiting for dirty turn");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    sub.request_resync(SnapshotReplaceReason::Resync);

    let r1 = tokio::time::timeout(Duration::from_secs(2), sub.next_event())
        .await
        .expect("pre-resync delta")
        .expect("event");
    let r2 = tokio::time::timeout(Duration::from_secs(2), sub.next_event())
        .await
        .expect("snapshot replaced")
        .expect("event");
    assert!(matches!(
        r1,
        BridgeEvent::SessionTurnDelta { turn, .. }
            if turn.turn_id == "turn-resync" && turn_prose(&turn) == "before-resync"
    ));
    assert!(matches!(
        r2,
        BridgeEvent::SessionSnapshotReplaced {
            reason: SnapshotReplaceReason::Resync,
            ..
        }
    ));

    sub.shutdown().await;

    // 4. Shutdown / stop flushes pending dirty turn immediately before closing the stream
    //    (using a 10s coalesce interval so only stop-triggered flushing can emit the delta).
    let stop_config = SessionSubscriberConfig {
        turn_delta_coalesce_interval: Duration::from_secs(10),
        ..SessionSubscriberConfig::default()
    };
    let mut stop_sub = start_sub(&handle, stop_config).await;
    let stop_initial = tokio::time::timeout(Duration::from_secs(2), stop_sub.next_event())
        .await
        .expect("initial event for stop_sub")
        .expect("event present");
    assert!(matches!(
        stop_initial,
        BridgeEvent::SessionSnapshotReplaced { .. }
    ));

    controller.emit_daemon_event(
        serde_json::from_value(json!({
            "type": "content_block_delta",
            "prompt_id": "turn-stop",
            "block_index": 0,
            "delta": { "type": "text", "text": "before-stop" }
        }))
        .expect("delta"),
    );
    let stop_dirty_deadline = Instant::now() + Duration::from_secs(2);
    while !stop_sub.subscriber().has_dirty_turns() {
        assert!(
            Instant::now() < stop_dirty_deadline,
            "timed out waiting for turn-stop dirty state"
        );
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    stop_sub.request_stop();

    let mut remaining = Vec::new();
    while let Some(ev) = tokio::time::timeout(Duration::from_secs(2), stop_sub.next_event())
        .await
        .expect("drain on stop")
    {
        remaining.push(ev);
    }
    assert!(
        remaining.iter().any(|ev| matches!(
            ev,
            BridgeEvent::SessionTurnDelta { turn, .. }
                if turn.turn_id == "turn-stop" && turn_prose(turn) == "before-stop"
        )),
        "expected pending dirty turn to flush on stop, got {remaining:?}"
    );

    handle.shutdown().await;
}

#[tokio::test]
async fn bounded_outbound_queue_applies_backpressure_without_dropping_non_delta_events() {
    let handle = start_sim("0simbackpressure").await;
    let config = SessionSubscriberConfig {
        outbound_event_capacity: 2,
        ..SessionSubscriberConfig::default()
    };
    let mut sub = start_sub(&handle, config).await;
    let controller = handle.controller();

    // Consumer is paused while we emit 12 non-delta events (> capacity 2).
    for i in 0..12 {
        controller.emit_daemon_event(
            serde_json::from_value(json!({
                "type": "session_title_changed",
                "source": "user",
                "title": format!("Title {i}"),
                "title_applied": true
            }))
            .expect("title"),
        );
    }

    // Give the subscriber task time to fill the capacity-2 outbound channel and wait on backpressure.
    tokio::time::sleep(Duration::from_millis(50)).await;

    // Drain initial snapshot + all 12 header updates; NONE may be dropped.
    let initial = tokio::time::timeout(Duration::from_secs(2), sub.next_event())
        .await
        .expect("initial snapshot")
        .expect("event");
    assert!(matches!(
        initial,
        BridgeEvent::SessionSnapshotReplaced { .. }
    ));

    let mut titles = Vec::new();
    while titles.len() < 12 {
        let ev = tokio::time::timeout(Duration::from_secs(2), sub.next_event())
            .await
            .expect("header event under backpressure")
            .expect("event");
        if let BridgeEvent::SessionHeaderUpdated { header, .. } = ev {
            titles.push(header.title);
        }
    }
    let expected: Vec<String> = (0..12).map(|i| format!("Title {i}")).collect();
    assert_eq!(titles, expected);

    sub.shutdown().await;
    handle.shutdown().await;
}

#[tokio::test]
async fn bounded_outbound_queue_never_blocks_stop_when_consumer_is_stalled() {
    let handle = start_sim("0simstopstalled").await;
    let config = SessionSubscriberConfig {
        outbound_event_capacity: 2,
        ..SessionSubscriberConfig::default()
    };
    let sub = start_sub(&handle, config).await;
    let controller = handle.controller();

    // Never read from `sub` (stalled consumer). Emit far more events than capacity 2 so
    // `forward_events` is blocked awaiting `events_tx.reserve()`.
    for i in 0..20 {
        controller.emit_daemon_event(
            serde_json::from_value(json!({
                "type": "session_title_changed",
                "source": "user",
                "title": format!("Stalled {i}"),
                "title_applied": true
            }))
            .expect("title"),
        );
    }
    tokio::time::sleep(Duration::from_millis(50)).await;

    // Shutdown MUST complete immediately even though the outbound channel is completely full.
    tokio::time::timeout(Duration::from_millis(500), sub.shutdown())
        .await
        .expect("shutdown must not block when outbound channel is full");

    handle.shutdown().await;
}

#[tokio::test]
async fn subscribed_pending_outcome_keeps_retrying_beyond_fast_window_without_sse_frames() {
    let handle = start_sim("0simpendinglong").await;
    let client = client_for(&handle);
    let config = SessionSubscriberConfig {
        reconnect_delay_ms: 2,
        ..SessionSubscriberConfig::default()
    };
    let sub = start_sub(&handle, config).await;
    let controller = handle.controller();

    let run = controller.run_scripted_turn(
        ScriptedTurn::default()
            .with_prose("Delayed outcome past 8 retries...")
            .without_turn_outcome()
            .leave_open(),
    );
    let prompt_id = run.prompt_id.clone();

    wait_for_summary(
        &sub,
        |summary| summary.activity.turn_in_flight,
        "turn in flight",
    )
    .await;

    controller.emit_daemon_event(
        serde_json::from_value(json!({
            "type": "session_idle",
            "prompt_id": prompt_id,
        }))
        .expect("session_idle event"),
    );

    let pending_deadline = Instant::now() + Duration::from_secs(5);
    while !sub.subscriber().is_outcome_pending() {
        assert!(
            Instant::now() < pending_deadline,
            "timed out waiting for pending outcome after SessionIdle"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    // With reconnect_delay_ms=2, the 8 fast backoff attempts sum to:
    // 2 + 4 + 8 + 16 + 32 + 64 + 64 + 64 = 254ms. Wait 450ms so we are well past
    // the 8-attempt threshold where Exhausted previously disabled retries permanently.
    tokio::time::sleep(Duration::from_millis(450)).await;
    assert!(sub.subscriber().is_outcome_pending());
    assert!(sub.summary().activity.turn_in_flight);

    // Append TurnOutcomeV1 directly to /history WITHOUT emitting any further SSE frame.
    let mut history_items = client
        .get_history(Some("fresh"), None, Some(500))
        .await
        .expect("fetch current history")
        .value
        .items;
    let next_index = history_items
        .last()
        .map(|item| item.raw_index + 1)
        .unwrap_or(0);
    history_items.push(pt_wire::PublicHistoryItemV1 {
        raw_index: next_index,
        lineage: "main".into(),
        attribution: pt_wire::PublicAttributionV1 {
            facet: None,
            model: None,
            provenance: "assistant".into(),
            secret_coverage: "none".into(),
            unknown_fields: BTreeMap::new(),
        },
        prompt_id: Some(prompt_id.clone()),
        emitted_at: Some("2099-01-01T00:00:05Z".into()),
        body: pt_wire::PublicHistoryBodyV1::TurnOutcomeV1(pt_wire::PublicTurnOutcomeBodyV1 {
            prompt_id: prompt_id.clone(),
            outcome: "completed".into(),
            ended_at: "2099-01-01T00:00:05Z".into(),
            superseded_by: None,
            unknown_fields: BTreeMap::new(),
        }),
        unknown_fields: BTreeMap::new(),
    });
    controller.set_history(history_items);

    // Low-frequency retry past attempt 8 must still fetch the outcome and settle the turn.
    wait_for_summary(
        &sub,
        |summary| {
            !summary.activity.turn_in_flight
                && summary.activity.unread_completion
                && !summary.activity.unread_error
        },
        "delayed outcome settled via low-frequency retry",
    )
    .await;
    assert!(!sub.subscriber().is_outcome_pending());

    sub.shutdown().await;
    handle.shutdown().await;
}

#[tokio::test]
async fn control_refresh_requests_stay_ordered_behind_queued_events_under_backpressure() {
    let handle = start_sim("0simrefreshorder").await;
    let config = SessionSubscriberConfig {
        outbound_event_capacity: 2,
        ..SessionSubscriberConfig::default()
    };
    let mut sub = start_sub(&handle, config).await;
    let control = sub.control_handle();
    let controller = handle.controller();

    // Fill the capacity-2 outbound channel with non-delta header updates while consumer is paused.
    for i in 0..6 {
        controller.emit_daemon_event(
            serde_json::from_value(json!({
                "type": "session_title_changed",
                "source": "user",
                "title": format!("Queued {i}"),
                "title_applied": true
            }))
            .expect("title"),
        );
    }
    tokio::time::sleep(Duration::from_millis(40)).await;

    // Request state + catalog refreshes through the ordered control channel while backpressured.
    control.request_refresh_state();
    control.request_refresh_catalog();

    // Drain events: all already-queued events (Queued 0, Queued 1) must arrive BEFORE the
    // refresh events (no overtaking under backpressure), and all 6 queued titles must arrive
    // in strict order without drops.
    let initial = tokio::time::timeout(Duration::from_secs(2), sub.next_event())
        .await
        .expect("initial snapshot")
        .expect("event");
    assert!(matches!(
        initial,
        BridgeEvent::SessionSnapshotReplaced { .. }
    ));

    let mut seen_titles = Vec::new();
    let mut saw_attached_refresh = false;
    let mut saw_catalog_refresh = false;
    while !(saw_attached_refresh && saw_catalog_refresh && seen_titles.len() >= 6) {
        let ev = tokio::time::timeout(Duration::from_secs(2), sub.next_event())
            .await
            .expect("ordered event")
            .expect("event");
        match ev {
            BridgeEvent::SessionHeaderUpdated { header, .. }
                if header.title.starts_with("Queued ") =>
            {
                // Ignore duplicate title re-emitted by refresh_state().
                if seen_titles.last() != Some(&header.title) {
                    seen_titles.push(header.title);
                }
            }
            BridgeEvent::SessionAttachedUpdated { .. } => {
                assert!(
                    seen_titles.len() >= 2,
                    "state refresh overtook already-queued events: saw {:?}",
                    seen_titles
                );
                saw_attached_refresh = true;
            }
            BridgeEvent::SessionCatalogUpdated { .. } => {
                assert!(
                    seen_titles.len() >= 2,
                    "catalog refresh overtook already-queued events: saw {:?}",
                    seen_titles
                );
                saw_catalog_refresh = true;
            }
            _ => {}
        }
    }
    let expected: Vec<String> = (0..6).map(|i| format!("Queued {i}")).collect();
    assert_eq!(seen_titles, expected);

    sub.shutdown().await;
    handle.shutdown().await;
}

#[tokio::test]
async fn stalled_network_refresh_services_flush_deadline_and_cancels_on_stop() {
    let handle = start_sim("0simstalledflush").await;
    let config = SessionSubscriberConfig {
        turn_delta_coalesce_interval: Duration::from_millis(24),
        ..SessionSubscriberConfig::default()
    };
    let mut sub = start_sub(&handle, config).await;
    let controller = handle.controller();

    // Drain initial snapshot.
    let initial = tokio::time::timeout(Duration::from_secs(2), sub.next_event())
        .await
        .expect("initial snapshot")
        .expect("event");
    assert!(matches!(
        initial,
        BridgeEvent::SessionSnapshotReplaced { .. }
    ));

    // Stall /state for 5s, then emit a streaming delta (arming the 24ms flush deadline)
    // and immediately trigger a state refresh so the loop enters the stalled HTTP fetch.
    controller.set_state_delay_ms(5_000);
    let _run = controller.run_scripted_turn(
        ScriptedTurn::default()
            .with_prose("Streaming delta during stalled refresh")
            .without_turn_outcome()
            .leave_open(),
    );
    tokio::time::sleep(Duration::from_millis(5)).await;
    sub.request_refresh_state();

    // Even though /state is stalled for 5s, the 24ms flush deadline must still deliver
    // the coalesced TurnUpdated event promptly.
    let deadline = Instant::now() + Duration::from_millis(500);
    let mut saw_turn_text = false;
    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if let Ok(Some(ev)) = tokio::time::timeout(remaining, sub.next_event()).await {
            if let BridgeEvent::SessionTurnDelta { turn, .. } = ev {
                let text = turn
                    .final_answer_markdown
                    .clone()
                    .unwrap_or_else(|| turn.pre_answer_prose.join(""));
                if text.contains("Streaming delta during stalled refresh") {
                    saw_turn_text = true;
                    break;
                }
            }
        }
    }
    assert!(
        saw_turn_text,
        "24ms flush deadline must still emit coalesced TurnUpdated while refresh is stalled"
    );

    // Stop must cancel the stalled 5s /state request immediately instead of blocking.
    tokio::time::timeout(Duration::from_millis(500), sub.shutdown())
        .await
        .expect("shutdown must cancel stalled network refresh immediately");

    handle.shutdown().await;
}

#[tokio::test]
async fn stalled_resync_baseline_cancels_immediately_on_stop() {
    let handle = start_sim("0simstalledresync").await;
    let sub = start_sub(&handle, SessionSubscriberConfig::default()).await;
    let controller = handle.controller();

    controller.set_state_delay_ms(5_000);
    sub.request_resync(SnapshotReplaceReason::Resync);
    tokio::time::sleep(Duration::from_millis(30)).await;

    tokio::time::timeout(Duration::from_millis(500), sub.shutdown())
        .await
        .expect("shutdown must cancel stalled baseline resync immediately");

    handle.shutdown().await;
}

#[tokio::test]
async fn control_resync_during_forwarding_does_not_suppress_reducer_rewind() {
    let handle = start_sim("0simrewindmerge").await;
    let config = SessionSubscriberConfig {
        outbound_event_capacity: 1,
        ..SessionSubscriberConfig::default()
    };
    let mut sub = start_sub(&handle, config).await;
    let control = sub.control_handle();
    let controller = handle.controller();

    // Do not drain the initial SessionSnapshotReplaced so the capacity-1 outbound channel is full.
    // Emit a rewind HistoryRewritten record with an unknown field so ingest_sync_record both
    // records a reducer Rewind resync request AND emits a diagnostic event that blocks in
    // forward_events().
    let mut unknown_fields = BTreeMap::new();
    unknown_fields.insert("extra_rewind_field".to_string(), json!(1));
    controller.emit_sync_record(SyncRecordKindV1::HistoryRewritten(
        HistoryRewrittenSyncRecord {
            reason: "rewind".to_string(),
            unknown_fields,
        },
    ));

    // Wait briefly for the subscriber to block in forward_events(), then send a weaker
    // control-channel Resync. It must merge with (not suppress) the reducer's Rewind request.
    tokio::time::sleep(Duration::from_millis(40)).await;
    control.request_resync(SnapshotReplaceReason::Resync);

    let initial = tokio::time::timeout(Duration::from_secs(2), sub.next_event())
        .await
        .expect("initial snapshot")
        .expect("event");
    assert!(matches!(
        initial,
        BridgeEvent::SessionSnapshotReplaced {
            reason: SnapshotReplaceReason::Initial,
            ..
        }
    ));

    let mut collected = Vec::new();
    wait_for_events(
        &mut sub,
        &mut collected,
        |events| {
            events
                .iter()
                .any(|event| matches!(event, BridgeEvent::SessionSnapshotReplaced { .. }))
        },
        "merged rewind snapshot replacement",
    )
    .await;

    let replacement_reason = collected.iter().find_map(|event| match event {
        BridgeEvent::SessionSnapshotReplaced { reason, .. } => Some(*reason),
        _ => None,
    });
    assert_eq!(
        replacement_reason,
        Some(SnapshotReplaceReason::Rewind),
        "control-channel Resync must preserve reducer-requested Rewind reason"
    );

    sub.shutdown().await;
    handle.shutdown().await;
}

#[tokio::test]
async fn repeated_control_refreshes_do_not_starve_inbound_sse_frames_or_outcome_retries() {
    let handle = start_sim("0simrefreshfair").await;
    let client = client_for(&handle);
    let config = SessionSubscriberConfig {
        reconnect_delay_ms: 5,
        ..SessionSubscriberConfig::default()
    };
    let mut sub = start_sub(&handle, config).await;
    let control = sub.control_handle();
    let controller = handle.controller();

    // Drain initial snapshot.
    let initial = tokio::time::timeout(Duration::from_secs(2), sub.next_event())
        .await
        .expect("initial snapshot")
        .expect("event");
    assert!(matches!(
        initial,
        BridgeEvent::SessionSnapshotReplaced { .. }
    ));

    // Start an open turn and emit session_idle so outcome_retry is armed.
    let run = controller.run_scripted_turn(
        ScriptedTurn::default()
            .with_prose("Waiting for outcome under refresh load")
            .without_turn_outcome()
            .leave_open(),
    );
    let prompt_id = run.prompt_id.clone();
    wait_for_summary(
        &sub,
        |summary| summary.activity.turn_in_flight,
        "turn in flight",
    )
    .await;
    controller.emit_daemon_event(
        serde_json::from_value(json!({
            "type": "session_idle",
            "prompt_id": prompt_id,
        }))
        .expect("session_idle event"),
    );
    let pending_deadline = Instant::now() + Duration::from_secs(5);
    while !sub.subscriber().is_outcome_pending() {
        assert!(
            Instant::now() < pending_deadline,
            "timed out waiting for pending outcome"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    // Add a small /state delay and continuously send RefreshState faster than /state finishes
    // so pending.refresh_state is always re-armed on every iteration.
    controller.set_state_delay_ms(12);
    let stop_spam = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stop_spam_bg = stop_spam.clone();
    let control_bg = control.clone();
    let spam_task = tokio::spawn(async move {
        while !stop_spam_bg.load(std::sync::atomic::Ordering::Relaxed) {
            control_bg.request_refresh_state();
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    });

    // Give the refresh loop a moment to saturate, then emit inbound SSE frames AND append
    // the delayed TurnOutcomeV1 directly to /history (resolved only via outcome_retry).
    tokio::time::sleep(Duration::from_millis(30)).await;
    for i in 0..4 {
        controller.emit_daemon_event(
            serde_json::from_value(json!({
                "type": "session_title_changed",
                "source": "user",
                "title": format!("Fair {i}"),
                "title_applied": true
            }))
            .expect("title"),
        );
    }

    let mut history_items = client
        .get_history(Some("fresh"), None, Some(500))
        .await
        .expect("fetch current history")
        .value
        .items;
    let next_index = history_items
        .last()
        .map(|item| item.raw_index + 1)
        .unwrap_or(0);
    history_items.push(pt_wire::PublicHistoryItemV1 {
        raw_index: next_index,
        lineage: "main".into(),
        attribution: pt_wire::PublicAttributionV1 {
            facet: None,
            model: None,
            provenance: "assistant".into(),
            secret_coverage: "none".into(),
            unknown_fields: BTreeMap::new(),
        },
        prompt_id: Some(prompt_id.clone()),
        emitted_at: Some("2099-01-01T00:00:05Z".into()),
        body: pt_wire::PublicHistoryBodyV1::TurnOutcomeV1(pt_wire::PublicTurnOutcomeBodyV1 {
            prompt_id: prompt_id.clone(),
            outcome: "completed".into(),
            ended_at: "2099-01-01T00:00:05Z".into(),
            superseded_by: None,
            unknown_fields: BTreeMap::new(),
        }),
        unknown_fields: BTreeMap::new(),
    });
    controller.set_history(history_items);

    // Inbound SSE frames must still be serviced promptly despite continuous refreshes.
    let mut seen_titles = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(3);
    while seen_titles.len() < 4 {
        let remaining = deadline.saturating_duration_since(Instant::now());
        assert!(
            !remaining.is_zero(),
            "inbound SSE frames were starved by repeated refreshes; only saw {:?}",
            seen_titles
        );
        let ev = tokio::time::timeout(remaining, sub.next_event())
            .await
            .expect("inbound SSE event under refresh load")
            .expect("event");
        if let BridgeEvent::SessionHeaderUpdated { header, .. } = ev {
            if header.title.starts_with("Fair ") && seen_titles.last() != Some(&header.title) {
                seen_titles.push(header.title);
            }
        }
    }
    assert_eq!(seen_titles, vec!["Fair 0", "Fair 1", "Fair 2", "Fair 3"]);

    // Outcome retry must also fire and settle the turn despite continuous refreshes.
    wait_for_summary(
        &sub,
        |summary| !summary.activity.turn_in_flight && summary.activity.unread_completion,
        "outcome retry settled turn under refresh load",
    )
    .await;
    assert!(!sub.subscriber().is_outcome_pending());

    stop_spam.store(true, std::sync::atomic::Ordering::Relaxed);
    let _ = spam_task.await;
    tokio::time::timeout(Duration::from_millis(500), sub.shutdown())
        .await
        .expect("shutdown must still cancel promptly under refresh load");
    handle.shutdown().await;
}

#[tokio::test]
async fn sustained_refresh_traffic_does_not_starve_event_delivery_or_network_progress_and_stop_cancels_immediately()
{
    let handle = start_sim("0simrefreshstarve").await;
    let config = SessionSubscriberConfig {
        reconnect_delay_ms: 5,
        outbound_event_capacity: 2,
        ..SessionSubscriberConfig::default()
    };
    let mut sub = start_sub(&handle, config).await;
    let control = sub.control_handle();
    let controller = handle.controller();

    let initial = tokio::time::timeout(Duration::from_secs(2), sub.next_event())
        .await
        .expect("initial snapshot")
        .expect("event");
    assert!(matches!(
        initial,
        BridgeEvent::SessionSnapshotReplaced { .. }
    ));

    // Continuously push >128 RefreshState control messages per yield so any unbounded
    // control drain or biased select on control_rx deterministically exhausts Tokio's
    // coop budget before polling event delivery or in-flight network futures.
    controller.set_state_delay_ms(10);
    let stop_spam = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stop_spam_bg = stop_spam.clone();
    let control_bg = control.clone();
    let spam_task = tokio::spawn(async move {
        let mut total_sent: usize = 0;
        while !stop_spam_bg.load(std::sync::atomic::Ordering::Relaxed) && total_sent < 200_000 {
            for _ in 0..256 {
                control_bg.request_refresh_state();
            }
            total_sent += 256;
            tokio::task::yield_now().await;
        }
    });

    // Yield once so the control channel is already saturated before emitting work.
    tokio::task::yield_now().await;

    // 1. Event delivery through forward_events must not be starved.
    for i in 0..4 {
        controller.emit_daemon_event(
            serde_json::from_value(json!({
                "type": "session_title_changed",
                "source": "user",
                "title": format!("Unstarved {i}"),
                "title_applied": true
            }))
            .expect("title"),
        );
    }

    let mut seen_titles = Vec::new();
    let title_deadline = Instant::now() + Duration::from_secs(3);
    while seen_titles.len() < 4 {
        let remaining = title_deadline.saturating_duration_since(Instant::now());
        assert!(
            !remaining.is_zero(),
            "event delivery was starved by sustained refresh traffic; only saw {:?}",
            seen_titles
        );
        let ev = tokio::time::timeout(remaining, sub.next_event())
            .await
            .expect("title event under sustained refresh flood")
            .expect("event");
        if let BridgeEvent::SessionHeaderUpdated { header, .. } = ev {
            if header.title.starts_with("Unstarved ")
                && seen_titles.last() != Some(&header.title)
            {
                seen_titles.push(header.title);
            }
        }
    }
    assert_eq!(
        seen_titles,
        vec!["Unstarved 0", "Unstarved 1", "Unstarved 2", "Unstarved 3"]
    );

    // 2. In-flight network progress (fetch_history_delta inside await_cancellable_with_flush)
    // must complete promptly while refresh traffic continues.
    let _run = controller.run_scripted_turn(
        ScriptedTurn::default().with_prose("Network progress under refresh flood"),
    );
    let turn_deadline = Instant::now() + Duration::from_secs(3);
    let mut saw_turn_prose = false;
    while !saw_turn_prose {
        let remaining = turn_deadline.saturating_duration_since(Instant::now());
        assert!(
            !remaining.is_zero(),
            "in-flight history delta network fetch was starved by sustained refresh traffic"
        );
        let ev = tokio::time::timeout(remaining, sub.next_event())
            .await
            .expect("turn event under sustained refresh flood")
            .expect("event");
        if let BridgeEvent::SessionTurnDelta { turn, .. } = ev {
            if turn
                .final_answer_markdown
                .as_deref()
                .is_some_and(|text| text.contains("Network progress under refresh flood"))
            {
                saw_turn_prose = true;
            }
        }
    }

    // 3. Stop must cancel immediately even when an in-flight refresh is stalled and a huge
    // RefreshState backlog is queued ahead of Stop.
    controller.set_state_delay_ms(5_000);
    for _ in 0..4_096 {
        control.request_refresh_state();
    }
    tokio::time::timeout(Duration::from_millis(500), sub.shutdown())
        .await
        .expect("Stop must cancel immediately despite stalled refresh and control backlog");

    stop_spam.store(true, std::sync::atomic::Ordering::Relaxed);
    let _ = spam_task.await;
    handle.shutdown().await;
}

#[tokio::test]
async fn fetch_history_from_reports_restarted_from_fresh_on_checkpoint_expiry() {
    let config = SimConfig::new()
        .with_history_page_item_limit(2)
        .with_seeded_turn("turn 1", ScriptedTurn::new().with_final_prose("ans 1"))
        .with_seeded_turn("turn 2", ScriptedTurn::new().with_final_prose("ans 2"))
        .with_seeded_turn("turn 3", ScriptedTurn::new().with_final_prose("ans 3"));
    let handle = SimDaemon::start(config).await.expect("start sim");
    let client = DaemonClient::new(
        handle.base_url(),
        pt_client::ZeroizingToken::new(handle.token().to_string()),
    );

    // First single-page batch from fresh: no restart.
    let page1 = pt_client::fetch_history_from(&client, None, 1)
        .await
        .expect("page 1");
    assert!(!page1.restarted_from_fresh);
    assert!(!page1.is_complete());
    let tok1 = page1.next_page.clone().expect("next_page after page 1");

    // Normal continuation without expiry: no restart, resumes past page 1.
    let page2 = pt_client::fetch_history_from(&client, Some(&tok1), 1)
        .await
        .expect("page 2");
    assert!(!page2.restarted_from_fresh);
    let page1_max = page1.items().map(|i| i.raw_index).max().unwrap();
    let page2_min = page2.items().map(|i| i.raw_index).min().unwrap();
    assert!(page2_min > page1_max);

    // Expire the next continuation token: fetch_history_from must restart from fresh
    // and report `restarted_from_fresh = true` so callers discard prior accumulated pages.
    handle.controller().expire_next_history_continuations(1);
    let restarted = pt_client::fetch_history_from(&client, Some(&tok1), 1)
        .await
        .expect("restarted page 1");
    assert!(
        restarted.restarted_from_fresh,
        "checkpoint expiry restart must be signalled via restarted_from_fresh"
    );
    let restarted_indices: Vec<u64> = restarted.items().map(|i| i.raw_index).collect();
    let page1_indices: Vec<u64> = page1.items().map(|i| i.raw_index).collect();
    assert_eq!(restarted_indices, page1_indices);

    handle.shutdown().await;
}

#[tokio::test]
async fn h1_m10_m11_l1_http_parity_subagent_vfs_attachments_and_job_results() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    // 1. End-to-end H1 + L1 against pt-sim: raw Message subagent history with truncation header,
    //    and multi-byte UTF-8 job output pagination.
    let handle = start_sim("sess-parity-h1-l1").await;
    handle.controller().set_history_page_item_limit(1);
    handle.controller().set_subagent_history(
        "sub-parity",
        vec![
            json!({
                "type": "user",
                "prompt_id": "p-1",
                "emitted_at": "2026-12-24T10:00:00Z",
                "content": "Check status"
            }),
            json!({
                "type": "assistant",
                "prompt_id": "p-1",
                "emitted_at": "2026-12-24T10:00:01Z",
                "blocks": [{ "type": "text", "text": "All green." }]
            }),
        ],
    );
    let client = client_for(&handle);
    let truncated_page = client
        .get_subagent_history("sub-parity", None, None)
        .await
        .expect("truncated subagent history");
    assert!(truncated_page.truncated);
    assert_eq!(truncated_page.offset, 0);
    assert_eq!(truncated_page.message_count, 1);

    let full_page = client
        .get_subagent_history("sub-parity", Some(0), Some(10))
        .await
        .expect("explicit window subagent history");
    assert!(!full_page.truncated);
    assert_eq!(full_page.message_count, 2);

    // 2. Mock HTTP responses for M10 (strict VFS/attachments) & M11 (image/blocks/is_error job result).
    async fn serve_once(body: String) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        });
        (format!("http://{addr}"), task)
    }

    // M11: image job result preserves text_fallback, structured_result, and is_error.
    let (url, task) = serve_once(
        json!({
            "handle": "j-img",
            "status": { "status": "completed", "exit_code": 0 },
            "is_error": true,
            "content": {
                "image": {
                    "media_type": "image/png",
                    "data": "iVBORw0KGgo=",
                    "text_fallback": "[screenshot]"
                }
            }
        })
        .to_string(),
    )
    .await;
    let mock = DaemonClient::new(url, ZeroizingToken::new("tok"));
    let img_res = mock.get_job_result("j-img").await.expect("image job result");
    task.await.unwrap();
    assert!(img_res.is_error);
    assert_eq!(img_res.output_text.as_deref(), Some("[screenshot]"));
    assert!(img_res.structured_result.is_some());

    // M11: blocks job result preserves text and structured blocks.
    let (url, task) = serve_once(
        json!({
            "handle": "j-blk",
            "status": { "status": "completed", "exit_code": 0 },
            "is_error": false,
            "content": {
                "blocks": [
                    { "type": "text", "text": "line 1" },
                    { "type": "text", "text": "line 2" }
                ]
            }
        })
        .to_string(),
    )
    .await;
    let mock = DaemonClient::new(url, ZeroizingToken::new("tok"));
    let blk_res = mock.get_job_result("j-blk").await.expect("blocks job result");
    task.await.unwrap();
    assert!(!blk_res.is_error);
    assert_eq!(blk_res.output_text.as_deref(), Some("line 1\nline 2"));
    assert!(blk_res.structured_result.is_some());

    // M10: malformed VFS index (missing entries) must error instead of fabricating empty.
    let (url, task) = serve_once(json!({ "path": "facets" }).to_string()).await;
    let mock = DaemonClient::new(url, ZeroizingToken::new("tok"));
    assert!(matches!(mock.get_vfs(Some("facets")).await, Err(ClientError::Decode(_))));
    task.await.unwrap();

    // M10: mismatched VFS content path must error.
    let (url, task) = serve_once(json!({ "path": "other.md", "content": "hi" }).to_string()).await;
    let mock = DaemonClient::new(url, ZeroizingToken::new("tok"));
    assert!(matches!(mock.get_vfs_content("facets/plan.md").await, Err(ClientError::Decode(_))));
    task.await.unwrap();

    // M10: attachment chunk with mismatched artifact_id or non-progressing empty chunk must error.
    let (url, task) = serve_once(
        json!({
            "artifact_id": "wrong-id",
            "media_type": "image/png",
            "offset": 0,
            "total_length": 4,
            "data_base64": "AAAA"
        })
        .to_string(),
    )
    .await;
    let mock = DaemonClient::new(url, ZeroizingToken::new("tok"));
    assert!(matches!(mock.get_attachment("att-1", Some(0)).await, Err(ClientError::Decode(_))));
    task.await.unwrap();

    let (url, task) = serve_once(
        json!({
            "artifact_id": "att-1",
            "media_type": "image/png",
            "offset": 0,
            "total_length": 4,
            "data_base64": ""
        })
        .to_string(),
    )
    .await;
    let mock = DaemonClient::new(url, ZeroizingToken::new("tok"));
    assert!(matches!(mock.get_attachment("att-1", Some(0)).await, Err(ClientError::Decode(_))));
    task.await.unwrap();

    // L1: non-progressing job output page must error.
    let (url, task) = serve_once(
        json!({
            "handle": "j-1",
            "channel": "stdout",
            "offset": 0,
            "limit": 65536,
            "total": 100,
            "content": ""
        })
        .to_string(),
    )
    .await;
    let mock = DaemonClient::new(url, ZeroizingToken::new("tok"));
    assert!(matches!(
        mock.get_job_output("j-1", pt_bridge::JobOutputStream::Stdout, None).await,
        Err(ClientError::Decode(_))
    ));
    task.await.unwrap();

    handle.shutdown().await;
}

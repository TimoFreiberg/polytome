#![allow(clippy::large_enum_variant, clippy::result_large_err)]

pub mod compat;
pub mod generated;
pub mod prompt_history;
pub mod strict;
pub mod types;

pub use generated::*;
pub use prompt_history::*;
pub use strict::*;
pub use types::*;

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use serde_json::json;

    use super::*;
    use crate::compat::{check_compatibility, DriftKind, LoadedSchemas};

    #[test]
    fn inventory_counts_match_polytoken_0_10_4() {
        assert_eq!(DAEMON_OPENAPI_ROUTES.len(), 68);
        assert_eq!(OUTPOST_OPENAPI_ROUTES.len(), 26);
        assert_eq!(SYNC_RECORD_SCHEMAS.len(), 39);
        assert_eq!(DAEMON_EVENT_SCHEMAS.len(), 83);
        assert_eq!(FLEET_EVENT_SCHEMAS.len(), 9);
        assert_eq!(builtin_tools().len(), 37);
        assert_eq!(builtin_slash_commands().len(), 29);
        assert!(!builtin_tui_actions().is_empty());
    }

    #[test]
    fn unknown_variants_decode_without_breaking_and_emit_diagnostics() {
        // 1. Unknown SyncRecordV1
        let sync_raw = json!({
            "revision": "42",
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "emitted_at": "2026-12-14T10:00:00Z",
            "record": {
                "type": "quantum_checkpoint_v99",
                "qubit_count": 128
            }
        })
        .to_string();
        let sync_decoded =
            decode_strict::<SyncRecordV1>(WireStreamKind::Sync, &sync_raw).expect("decodes");
        assert_eq!(sync_decoded.diagnostics.len(), 1);
        assert_eq!(
            sync_decoded.diagnostics[0].reason,
            UnknownWireReason::UnknownVariant
        );
        assert_eq!(
            sync_decoded.diagnostics[0].wire_type.as_deref(),
            Some("quantum_checkpoint_v99")
        );
        assert!(matches!(
            sync_decoded.value.record,
            SyncRecordKindV1::Unknown(_)
        ));
        // Roundtrip preserves raw JSON
        let reserialized: serde_json::Value =
            serde_json::to_value(&sync_decoded.value).expect("serializes");
        assert_eq!(reserialized["record"]["type"], "quantum_checkpoint_v99");
        assert_eq!(reserialized["record"]["qubit_count"], 128);

        // 2. Unknown DaemonEventEnvelope
        let ev_raw = json!({
            "seq": 17,
            "emitted_at": "2026-12-14T10:01:00Z",
            "session_id": "0ge5z3-crate",
            "event": {
                "type": "future_telemetry_ping_v2",
                "latency_ns": 9900
            }
        })
        .to_string();
        let ev_decoded =
            decode_strict::<DaemonEventEnvelope>(WireStreamKind::DaemonEvent, &ev_raw)
                .expect("decodes");
        assert_eq!(ev_decoded.diagnostics.len(), 1);
        assert_eq!(
            ev_decoded.diagnostics[0].reason,
            UnknownWireReason::UnknownVariant
        );
        assert_eq!(
            ev_decoded.diagnostics[0].wire_type.as_deref(),
            Some("future_telemetry_ping_v2")
        );
        if let DaemonEvent::Unknown(ref u) = ev_decoded.value.event {
            assert_eq!(u.diagnostic.reason, UnknownWireReason::UnknownVariant);
            assert_eq!(
                u.diagnostic.wire_type.as_deref(),
                Some("future_telemetry_ping_v2")
            );
        } else {
            panic!("expected DaemonEvent::Unknown");
        }

        // 3. Unknown PublicHistoryItemV1 body AND unknown PublicBlockV1
        let hist_raw = json!({
            "raw_index": 5,
            "lineage": "BBBBBBBBBBBBBBBBBBBBBB",
            "emitted_at": "2026-12-14T10:02:00Z",
            "attribution": {
                "provenance": "captured",
                "secret_coverage": "current_inventory"
            },
            "body": {
                "type": "hologram_projection_v3",
                "frames": 60
            }
        })
        .to_string();
        let hist_decoded =
            decode_strict::<PublicHistoryItemV1>(WireStreamKind::History, &hist_raw)
                .expect("decodes");
        assert_eq!(hist_decoded.diagnostics.len(), 1);
        assert_eq!(
            hist_decoded.diagnostics[0].reason,
            UnknownWireReason::UnknownVariant
        );
        assert_eq!(
            hist_decoded.diagnostics[0].wire_type.as_deref(),
            Some("hologram_projection_v3")
        );

        let block_raw = json!({
            "type": "audio_waveform_v1",
            "duration_ms": 1200
        })
        .to_string();
        let block_decoded =
            decode_strict::<PublicBlockV1>(WireStreamKind::History, &block_raw).expect("decodes");
        assert_eq!(block_decoded.diagnostics.len(), 1);
        assert_eq!(
            block_decoded.diagnostics[0].wire_type.as_deref(),
            Some("audio_waveform_v1")
        );

        // 4. Unknown Interrogative type inside DaemonEvent::Interrogative
        let interrogative_raw = json!({
            "seq": 19,
            "emitted_at": "2026-12-14T10:03:00Z",
            "session_id": "0ge5z3-crate",
            "event": {
                "type": "interrogative",
                "interrogative_id": "11111111-1111-1111-1111-111111111111",
                "interrogative_type": "biometric_hardware_key_v2",
                "prompt_id": "22222222-2222-2222-2222-222222222222",
                "question": "Touch YubiKey to authorize deployment"
            }
        })
        .to_string();
        let int_decoded =
            decode_strict::<DaemonEventEnvelope>(WireStreamKind::DaemonEvent, &interrogative_raw)
                .expect("decodes");
        assert_eq!(int_decoded.diagnostics.len(), 1);
        assert_eq!(
            int_decoded.diagnostics[0].reason,
            UnknownWireReason::UnknownVariant
        );
        assert_eq!(
            int_decoded.diagnostics[0].wire_type.as_deref(),
            Some("biometric_hardware_key_v2")
        );
    }

    #[test]
    fn known_variants_preserve_data_and_report_unhandled_fields_recursively() {
        let raw = json!({
            "seq": 21,
            "emitted_at": "2026-12-14T10:05:00Z",
            "session_id": "0ge5z3-crate",
            "envelope_extra": true,
            "event": {
                "type": "ask_user_question",
                "interrogative_id": "33333333-3333-3333-3333-333333333333",
                "prompt_id": "44444444-4444-4444-4444-444444444444",
                "future_priority": "urgent",
                "payload": {
                    "questions": [
                        {
                            "id": "q1",
                            "question": "Which architecture?",
                            "mode": "single_select",
                            "allow_free_text": true,
                            "question_extra": {"hint": "fast"},
                            "options": [
                                {
                                    "id": "opt_a",
                                    "label": "Option A",
                                    "description": "Clean approach",
                                    "option_badge": "recommended"
                                }
                            ]
                        }
                    ]
                }
            }
        })
        .to_string();

        let decoded =
            decode_strict::<DaemonEventEnvelope>(WireStreamKind::DaemonEvent, &raw)
                .expect("decodes known variant");

        // Known fields remain 100% intact
        match &decoded.value.event {
            DaemonEvent::AskUserQuestion(ev) => {
                assert_eq!(ev.payload.questions.len(), 1);
                assert_eq!(ev.payload.questions[0].id, "q1");
                assert_eq!(ev.payload.questions[0].options[0].label, "Option A");
            }
            other => panic!("unexpected event: {other:?}"),
        }

        // Unhandled fields at every level are reported with exact paths
        assert_eq!(decoded.diagnostics.len(), 1);
        let diag = &decoded.diagnostics[0];
        assert_eq!(diag.reason, UnknownWireReason::UnhandledFields);
        assert_eq!(diag.wire_type.as_deref(), Some("ask_user_question"));
        assert!(diag
            .unhandled_field_paths
            .contains(&"envelope_extra".to_string()));
        assert!(diag
            .unhandled_field_paths
            .contains(&"event.future_priority".to_string()));
        assert!(diag
            .unhandled_field_paths
            .contains(&"event.payload.questions[0].question_extra.hint".to_string()));
        assert!(diag
            .unhandled_field_paths
            .contains(&"event.payload.questions[0].options[0].option_badge".to_string()));
    }

    fn discover_polytoken_bin() -> PathBuf {
        if let Some(env_bin) = std::env::var_os("POLYTOKEN_BIN").filter(|v| !v.is_empty()) {
            return PathBuf::from(env_bin);
        }
        let mut search_dirs: Vec<PathBuf> = std::env::var_os("PATH")
            .map(|p| std::env::split_paths(&p).collect())
            .unwrap_or_default();
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            search_dirs.push(home.join(".nix-profile/bin"));
            search_dirs.push(home.join(".local/bin"));
            search_dirs.push(home.join(".cargo/bin"));
        }
        search_dirs.extend([
            PathBuf::from("/nix/var/nix/profiles/default/bin"),
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ]);
        for dir in search_dirs {
            let candidate = dir.join("polytoken");
            if candidate.is_file() {
                return candidate;
            }
        }
        PathBuf::from("polytoken")
    }

    #[test]
    fn check_compat_passes_live_0_10_4_and_fails_on_synthetic_mutations() {
        let bin = discover_polytoken_bin();
        let live = LoadedSchemas::from_polytoken_bin(&bin).expect("loads live polytoken schemas");
        let report = check_compatibility(&live).expect("evaluates compatibility");
        assert!(
            report.is_compatible(),
            "expected 0 drifts on Polytoken 0.10.4, got:\n{}",
            report.format_human()
        );

        // Mutate schemas: add a new route, add a new DaemonEvent variant, and add a new field on turn_outcome_v1
        let mut mutated = live.clone();
        mutated.openapi["paths"]["/quantum-warp"] = json!({
            "post": {
                "operationId": "quantum_warp"
            }
        });
        let event_arr = mutated.event_schema["oneOf"]
            .as_array_mut()
            .expect("event oneOf array");
        // Add extra field to turn_outcome_v1
        for variant in event_arr.iter_mut() {
            if variant["properties"]["type"]["const"] == "turn_outcome_v1" {
                variant["properties"]["token_cost_usd"] = json!({ "type": "number" });
            }
        }
        // Add brand new DaemonEvent variant
        event_arr.push(json!({
            "type": "object",
            "properties": {
                "type": { "type": "string", "const": "brand_new_event_v9" },
                "payload": { "type": "string" }
            },
            "required": ["type", "payload"]
        }));

        let drift_report = check_compatibility(&mutated).expect("evaluates mutated schemas");
        assert!(!drift_report.is_compatible());
        assert!(drift_report.drifts.iter().any(|d| {
            d.domain == "daemon_routes"
                && d.kind == DriftKind::Added
                && d.item == "POST /quantum-warp"
        }));
        assert!(drift_report.drifts.iter().any(|d| {
            d.domain == "daemon_events"
                && d.kind == DriftKind::Added
                && d.item == "turn_outcome_v1.token_cost_usd"
        }));
        assert!(drift_report.drifts.iter().any(|d| {
            d.domain == "daemon_events"
                && d.kind == DriftKind::Added
                && d.item == "brand_new_event_v9"
        }));
    }
}

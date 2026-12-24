use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

static NEXT_DIAGNOSTIC_ID: AtomicU64 = AtomicU64::new(1);

fn next_diagnostic_id(stream: WireStreamKind, reason: UnknownWireReason) -> String {
    let seq = NEXT_DIAGNOSTIC_ID.fetch_add(1, Ordering::Relaxed);
    format!("wire-diag-{}-{}-{seq}", stream.as_str(), reason.as_str())
}

/// Stream or endpoint category where an unknown wire item or unhandled field was observed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WireStreamKind {
    Sync,
    DaemonEvent,
    History,
    HttpResponse,
}

impl WireStreamKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Sync => "sync",
            Self::DaemonEvent => "daemon_event",
            Self::History => "history",
            Self::HttpResponse => "http_response",
        }
    }
}

/// Classification for [`UnknownWireDiagnostic`], matching `bridge-contract.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnknownWireReason {
    UnknownVariant,
    UnhandledFields,
    DecodeError,
}

impl UnknownWireReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UnknownVariant => "unknown_variant",
            Self::UnhandledFields => "unhandled_fields",
            Self::DecodeError => "decode_error",
        }
    }
}

/// Loud, inspectable diagnostic emitted whenever an unknown variant, unexpected wire field,
/// or malformed wire frame arrives. Matches `UnknownWireDiagnostic` in `bridge-contract.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnknownWireDiagnostic {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emitted_at: Option<String>,
    pub stream: WireStreamKind,
    pub reason: UnknownWireReason,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wire_type: Option<String>,
    #[serde(default)]
    pub unhandled_field_paths: Vec<String>,
    pub raw_json: String,
}

// Diagnostics cross IPC. Keep shape and discriminators, never arbitrary strings,
// even under newly introduced fields. Invalid JSON cannot be safely excerpted.
fn wire_tag(value: &str) -> bool {
    !value.is_empty() && value.len() <= 96
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn diagnostic_excerpt(raw: &str) -> String {
    fn scrub(value: &mut Value, depth: usize) {
        match value {
            Value::Object(map) if depth < 8 => {
                for (key, child) in map {
                    if key == "type" && child.as_str().is_some_and(wire_tag) {
                        continue;
                    }
                    let name = key.to_ascii_lowercase();
                    if ["env", "token", "secret", "auth", "password", "credential",
                        "cookie", "key", "attachment", "data", "body", "image", "signature"]
                        .iter().any(|part| name.contains(part)) {
                        *child = Value::from("<redacted>");
                    } else {
                        scrub(child, depth + 1);
                    }
                }
            }
            Value::Array(items) if depth < 8 => {
                items.truncate(8);
                for item in items { scrub(item, depth + 1); }
            }
            Value::Bool(_) | Value::Null => {}
            Value::Number(_) => *value = Value::from("<number>"),
            _ => *value = Value::from("<redacted>"),
        }
    }
    let Ok(mut value) = serde_json::from_str::<Value>(raw) else {
        return r#"{"error":"invalid JSON"}"#.into();
    };
    scrub(&mut value, 0);
    let mut excerpt = value.to_string();
    if excerpt.len() > 4096 {
        excerpt.truncate(excerpt.floor_char_boundary(4093));
        excerpt.push('…');
    }
    excerpt
}

impl UnknownWireDiagnostic {
    pub fn unknown_variant(
        stream: WireStreamKind,
        wire_type: Option<String>,
        emitted_at: Option<String>,
        raw_json: String,
    ) -> Self {
        Self {
            id: next_diagnostic_id(stream, UnknownWireReason::UnknownVariant),
            emitted_at,
            stream,
            reason: UnknownWireReason::UnknownVariant,
            wire_type: wire_type.filter(|tag| wire_tag(tag)),
            unhandled_field_paths: Vec::new(),
            raw_json: diagnostic_excerpt(&raw_json),
        }
    }

    pub fn unhandled_fields(
        stream: WireStreamKind,
        wire_type: Option<String>,
        emitted_at: Option<String>,
        mut unhandled_field_paths: Vec<String>,
        raw_json: String,
    ) -> Self {
        unhandled_field_paths.sort();
        unhandled_field_paths.dedup();
        Self {
            id: next_diagnostic_id(stream, UnknownWireReason::UnhandledFields),
            emitted_at,
            stream,
            reason: UnknownWireReason::UnhandledFields,
            wire_type: wire_type.filter(|tag| wire_tag(tag)),
            unhandled_field_paths,
            raw_json: diagnostic_excerpt(&raw_json),
        }
    }

    pub fn decode_error(
        stream: WireStreamKind,
        wire_type: Option<String>,
        emitted_at: Option<String>,
        raw_json: String,
    ) -> Self {
        Self {
            id: next_diagnostic_id(stream, UnknownWireReason::DecodeError),
            emitted_at,
            stream,
            reason: UnknownWireReason::DecodeError,
            wire_type: wire_type.filter(|tag| wire_tag(tag)),
            unhandled_field_paths: Vec::new(),
            raw_json: diagnostic_excerpt(&raw_json),
        }
    }
}

/// Explicit fallback payload carried by open wire unions (`SyncRecordKindV1::Unknown`,
/// `DaemonEvent::Unknown`, `PublicHistoryBodyV1::Unknown`, `PublicBlockV1::Unknown`,
/// `InterrogativeType::Unknown`, `SessionHistoryItem::Unknown`, `FleetEventV1::Unknown`).
///
/// Serializes back to its exact original JSON payload while preserving an immediate
/// [`UnknownWireDiagnostic`] for callers inspecting the decoded enum directly.
#[derive(Debug, Clone, PartialEq)]
pub struct UnknownVariant {
    pub diagnostic: UnknownWireDiagnostic,
    pub raw: Value,
}

impl UnknownVariant {
    pub fn from_value(
        default_stream: WireStreamKind,
        wire_type: Option<String>,
        emitted_at: Option<String>,
        raw: Value,
    ) -> Self {
        let raw_json = serde_json::to_string(&raw).unwrap_or_else(|_| "null".to_string());
        let diagnostic =
            UnknownWireDiagnostic::unknown_variant(default_stream, wire_type, emitted_at, raw_json);
        Self { diagnostic, raw }
    }

    pub fn wire_type(&self) -> Option<&str> {
        self.diagnostic.wire_type.as_deref()
    }
}

impl Serialize for UnknownVariant {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        self.raw.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for UnknownVariant {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = Value::deserialize(deserializer)?;
        let wire_type = raw
            .get("type")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or_else(|| raw.as_str().map(ToOwned::to_owned));
        let emitted_at = raw
            .get("emitted_at")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        Ok(Self::from_value(
            WireStreamKind::HttpResponse,
            wire_type,
            emitted_at,
            raw,
        ))
    }
}

/// Accumulator used while walking a decoded wire structure for unknown variants and
/// flattened unexpected fields.
#[derive(Debug, Default)]
pub struct WireIssueCollector {
    pub unknown_variants: Vec<UnknownWireDiagnostic>,
    pub unhandled_field_paths: Vec<String>,
    pub primary_wire_type: Option<String>,
    pub primary_emitted_at: Option<String>,
}

impl WireIssueCollector {
    pub fn record_unknown_variant(&mut self, variant: &UnknownVariant) {
        self.unknown_variants.push(variant.diagnostic.clone());
    }

    pub fn record_unknown_fields(&mut self, prefix: &str, fields: &BTreeMap<String, Value>) {
        for (key, value) in fields {
            let path = join_field_path(prefix, key);
            collect_leaf_paths(&path, value, &mut self.unhandled_field_paths);
        }
    }
}

pub fn join_field_path(prefix: &str, key: &str) -> String {
    if prefix.is_empty() {
        key.to_string()
    } else {
        format!("{prefix}.{key}")
    }
}

pub fn join_index_path(prefix: &str, index: usize) -> String {
    if prefix.is_empty() {
        format!("[{index}]")
    } else {
        format!("{prefix}[{index}]")
    }
}

fn collect_leaf_paths(prefix: &str, value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Object(map) if !map.is_empty() => {
            out.push(prefix.to_string());
            for (k, v) in map {
                let child = join_field_path(prefix, k);
                collect_leaf_paths(&child, v, out);
            }
        }
        _ => out.push(prefix.to_string()),
    }
}

/// Trait implemented by wire envelopes, unions, and nested payloads so any unknown variant
/// or unexpected extra field anywhere in the tree produces an [`UnknownWireDiagnostic`].
pub trait WireStrict {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector);

    fn collect_wire_diagnostics(
        &self,
        stream: WireStreamKind,
        raw_json: &str,
        emitted_at: Option<&str>,
    ) -> Vec<UnknownWireDiagnostic> {
        let mut collector = WireIssueCollector::default();
        self.collect_issues("", &mut collector);

        let effective_emitted_at = emitted_at
            .map(ToOwned::to_owned)
            .or(collector.primary_emitted_at);

        let mut out = Vec::new();
        for mut diag in collector.unknown_variants {
            diag.stream = stream;
            if diag.emitted_at.is_none() {
                diag.emitted_at.clone_from(&effective_emitted_at);
            }
            if !raw_json.is_empty() {
                diag.raw_json = diagnostic_excerpt(raw_json);
            }
            out.push(diag);
        }

        if !collector.unhandled_field_paths.is_empty() {
            out.push(UnknownWireDiagnostic::unhandled_fields(
                stream,
                collector.primary_wire_type,
                effective_emitted_at,
                collector.unhandled_field_paths,
                raw_json.to_string(),
            ));
        }

        out
    }
}

impl<T: WireStrict> WireStrict for Option<T> {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        if let Some(inner) = self {
            inner.collect_issues(prefix, collector);
        }
    }
}

impl<T: WireStrict> WireStrict for Box<T> {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        (**self).collect_issues(prefix, collector);
    }
}

impl<T: WireStrict> WireStrict for Vec<T> {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        for (idx, item) in self.iter().enumerate() {
            let item_path = join_index_path(prefix, idx);
            item.collect_issues(&item_path, collector);
        }
    }
}

/// Result of decoding a wire payload with strict unknown-variant and extra-field inspection.
#[derive(Debug, Clone, PartialEq)]
pub struct StrictDecoded<T> {
    pub value: T,
    pub diagnostics: Vec<UnknownWireDiagnostic>,
}

impl<T> StrictDecoded<T> {
    pub fn is_clean(&self) -> bool {
        self.diagnostics.is_empty()
    }
}

/// Decodes `raw_json` into `T` while surfacing any unknown variants, unhandled fields, or
/// malformed frames as [`UnknownWireDiagnostic`] values without panicking.
pub fn decode_strict<T>(
    stream: WireStreamKind,
    raw_json: &str,
) -> Result<StrictDecoded<T>, UnknownWireDiagnostic>
where
    T: DeserializeOwned + WireStrict,
{
    let raw_val: Value = match serde_json::from_str(raw_json) {
        Ok(v) => v,
        Err(_) => {
            return Err(UnknownWireDiagnostic::decode_error(
                stream,
                None,
                None,
                raw_json.to_string(),
            ));
        }
    };

    let guessed_emitted_at = raw_val
        .get("emitted_at")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let guessed_wire_type = raw_val
        .get("event")
        .and_then(|e| e.get("type"))
        .and_then(Value::as_str)
        .or_else(|| {
            raw_val
                .get("record")
                .and_then(|r| r.get("type"))
                .and_then(Value::as_str)
        })
        .or_else(|| raw_val.get("type").and_then(Value::as_str))
        .map(ToOwned::to_owned);

    let value: T = match serde_json::from_value(raw_val) {
        Ok(v) => v,
        Err(_) => {
            return Err(UnknownWireDiagnostic::decode_error(
                stream,
                guessed_wire_type,
                guessed_emitted_at,
                raw_json.to_string(),
            ));
        }
    };

    let diagnostics =
        value.collect_wire_diagnostics(stream, raw_json, guessed_emitted_at.as_deref());
    Ok(StrictDecoded { value, diagnostics })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn h5_unknown_wire_diagnostics_redact_sensitive_state_and_preserve_structure() {
        let sensitive_payload = serde_json::json!({
            "type": "future_state_event",
            "env": {
                "ANTHROPIC_API_KEY": "sk-ant-secret-999",
                "PATH": "/usr/local/bin"
            },
            "operation_token": "op-tok-secret-abc",
            "credentials": { "bearer": "bearer-xyz" },
            "attachment": { "body": "private-file-contents", "data_base64": "c2VjcmV0" },
            "signature": "sig-private-123",
            "nested_unknown": {
                "flag": true,
                "count": 42,
                "label": "sensitive-user-prompt-text"
            }
        })
        .to_string();

        let unknown_diag = UnknownWireDiagnostic::unknown_variant(
            WireStreamKind::DaemonEvent,
            Some("future_state_event".to_string()),
            Some("2026-12-24T00:00:00Z".to_string()),
            sensitive_payload.clone(),
        );
        let unhandled_diag = UnknownWireDiagnostic::unhandled_fields(
            WireStreamKind::HttpResponse,
            Some("state".to_string()),
            None,
            vec!["nested_unknown".to_string(), "nested_unknown.flag".to_string()],
            sensitive_payload.clone(),
        );
        let decode_diag = UnknownWireDiagnostic::decode_error(
            WireStreamKind::Sync,
            Some("bad_tag with spaces!".to_string()),
            None,
            "{not valid json sk-ant-secret-999".to_string(),
        );

        for diag in [&unknown_diag, &unhandled_diag, &decode_diag] {
            for secret in [
                "sk-ant-secret-999",
                "ANTHROPIC_API_KEY",
                "op-tok-secret-abc",
                "bearer-xyz",
                "private-file-contents",
                "c2VjcmV0",
                "sig-private-123",
                "sensitive-user-prompt-text",
            ] {
                assert!(
                    !diag.raw_json.contains(secret),
                    "diagnostic leaked secret `{secret}`: {}",
                    diag.raw_json
                );
            }
        }

        assert_eq!(unknown_diag.wire_type.as_deref(), Some("future_state_event"));
        assert!(unknown_diag.raw_json.contains(r#""type":"future_state_event""#));
        assert!(unknown_diag.raw_json.contains(r#""env":"<redacted>""#));
        assert!(unknown_diag.raw_json.contains(r#""nested_unknown""#));
        assert!(unknown_diag.raw_json.contains(r#""flag":true"#));
        assert!(unknown_diag.raw_json.contains(r#""count":"<number>""#));
        assert_eq!(
            unhandled_diag.unhandled_field_paths,
            vec!["nested_unknown", "nested_unknown.flag"]
        );
        assert_eq!(decode_diag.wire_type, None);
        assert_eq!(decode_diag.raw_json, r#"{"error":"invalid JSON"}"#);
    }
}

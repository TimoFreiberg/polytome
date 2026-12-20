//! Strict Polytoken v0.10.4 reload response parsing, redaction, and status mapping.

use std::collections::BTreeMap;

use pt_bridge::{ReloadDaemonResponse, SessionReloadPhase, SessionReloadStatus};
use pt_wire::{UnknownWireDiagnostic, WireStreamKind};
use serde_json::{Map, Value};

use crate::client::Fetched;
use crate::error::ClientError;

const KNOWN_RELOAD_RESPONSE_KEYS: &[&str] = &[
    "queued",
    "facets_changed",
    "hooks_changed",
    "permissions_changed",
    "context_files_reloaded",
    "extensions_changed",
    "subagents_changed",
    "skills_changed",
    "mcp_servers_changed",
    "permission_monitor_changed",
    "plugins_changed",
    "plugins_deferred",
    "failed",
    "failed_details",
    "resulting_cursor",
    "target_revision",
];

const MAX_SAFE_DETAIL_CHARS: usize = 240;

pub const LABEL_RELOADING: &str = "Reloading";
pub const LABEL_WAITING_FOR_IDLE: &str = "Waiting for idle";
pub const LABEL_NEEDS_ATTENTION: &str = "Config needs attention";

/// Sanitizes operator-facing reload failure details and error strings so secret values,
/// bearer tokens, URL credentials, and raw multiline config fragments are never surfaced.
pub fn sanitize_reload_text(raw: &str) -> String {
    let first_line = raw
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    if first_line.is_empty() {
        return String::new();
    }
    let scrubbed = scrub_secrets_in_line(first_line);
    if scrubbed.chars().count() > MAX_SAFE_DETAIL_CHARS {
        let mut out: String = scrubbed.chars().take(MAX_SAFE_DETAIL_CHARS - 1).collect();
        out.push('…');
        out
    } else {
        scrubbed
    }
}

fn is_auth_scheme(token: &str) -> bool {
    let norm = token
        .trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | ';'))
        .to_ascii_lowercase();
    matches!(norm.as_str(), "bearer" | "basic" | "token" | "digest")
}

fn scrub_secrets_in_line(line: &str) -> String {
    let line = scrub_url_userinfo(line);
    let mut out = Vec::new();
    let tokens: Vec<&str> = line.split_whitespace().collect();
    let mut idx = 0;
    while idx < tokens.len() {
        let tok = tokens[idx];
        let lower = tok.to_ascii_lowercase();

        // Standalone "Bearer <token>" or "Basic <token>"
        if lower == "bearer" || lower == "basic" {
            out.push(tok.to_string());
            if idx + 1 < tokens.len() {
                out.push("<redacted>".to_string());
                idx += 2;
                continue;
            }
            idx += 1;
            continue;
        }

        // Inline key=value or key:value where key looks sensitive
        if let Some((prefix, sep)) = split_sensitive_kv(tok) {
            if tok.len() > prefix.len() + 1 {
                let val_part = &tok[prefix.len() + 1..];
                if is_auth_scheme(val_part) && idx + 1 < tokens.len() {
                    // e.g. "Authorization=Bearer <jwt>" or "Authorization:Basic <b64>"
                    out.push(format!("{prefix}{sep}{val_part}"));
                    out.push("<redacted>".to_string());
                    idx += 2;
                    continue;
                }
                out.push(format!("{prefix}{sep}<redacted>"));
                idx += 1;
                continue;
            }
            // "Authorization:" or "api_key:" followed by value in next token(s)
            out.push(tok.to_string());
            if idx + 1 < tokens.len() {
                if is_auth_scheme(tokens[idx + 1]) && idx + 2 < tokens.len() {
                    // e.g. "Authorization: Bearer <jwt>" or "Authorization: Basic <b64>"
                    out.push(tokens[idx + 1].to_string());
                    out.push("<redacted>".to_string());
                    idx += 3;
                    continue;
                }
                out.push("<redacted>".to_string());
                idx += 2;
                continue;
            }
            idx += 1;
            continue;
        }

        // Standalone secret-looking token prefixes
        if looks_like_secret_token(tok) {
            out.push("<redacted>".to_string());
            idx += 1;
            continue;
        }

        out.push(tok.to_string());
        idx += 1;
    }
    out.join(" ")
}

fn scrub_url_userinfo(input: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(scheme_idx) = rest.find("://") {
        let after_scheme = &rest[scheme_idx + 3..];
        let end = after_scheme
            .find(|c: char| c.is_whitespace() || c == '/' || c == '"' || c == '\'' || c == ')')
            .unwrap_or(after_scheme.len());
        let authority = &after_scheme[..end];
        if let Some(at_idx) = authority.rfind('@') {
            result.push_str(&rest[..scheme_idx + 3]);
            result.push_str("<redacted>@");
            result.push_str(&authority[at_idx + 1..]);
            rest = &after_scheme[end..];
        } else {
            result.push_str(&rest[..scheme_idx + 3]);
            rest = after_scheme;
        }
    }
    result.push_str(rest);
    result
}

fn is_sensitive_key(key: &str) -> bool {
    let norm = key
        .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
        .to_ascii_lowercase();
    matches!(
        norm.as_str(),
        "api_key"
            | "apikey"
            | "api-key"
            | "token"
            | "access_token"
            | "refresh_token"
            | "auth_token"
            | "bearer"
            | "secret"
            | "client_secret"
            | "password"
            | "passwd"
            | "authorization"
            | "credential"
            | "credentials"
            | "private_key"
            | "x-api-key"
    ) || norm.ends_with("_api_key")
        || norm.ends_with("_token")
        || norm.ends_with("_secret")
        || norm.ends_with("_password")
}

fn split_sensitive_kv(token: &str) -> Option<(&str, char)> {
    for sep in ['=', ':'] {
        if let Some(pos) = token.find(sep) {
            let key = &token[..pos];
            if !key.is_empty() && is_sensitive_key(key) {
                return Some((key, sep));
            }
        }
    }
    None
}

fn looks_like_secret_token(token: &str) -> bool {
    let trimmed = token.trim_matches(|c: char| {
        matches!(
            c,
            '"' | '\'' | ',' | ';' | ')' | '(' | '[' | ']' | '{' | '}' | '.'
        )
    });
    if trimmed.len() < 10 {
        return false;
    }
    const PREFIXES: &[&str] = &[
        "sk-",
        "sk_",
        "pk-",
        "pk_",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "AIza",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "AKIA",
        "ASIA",
        "glpat-",
        "hf_",
    ];
    PREFIXES.iter().any(|prefix| trimmed.starts_with(prefix))
}

/// Redacts an arbitrary JSON value for safe inclusion in an inspectable reload diagnostic.
/// Known keys preserve booleans/arrays of sanitized strings; unknown keys have their values
/// replaced with `"<redacted>"`.
pub fn redact_reload_wire_json(
    value: &Value,
    known_keys: &[&str],
) -> String {
    let redacted = match value {
        Value::Object(map) => {
            let mut out = Map::new();
            for (key, val) in map {
                if known_keys.contains(&key.as_str()) {
                    out.insert(key.clone(), redact_known_value(val));
                } else {
                    out.insert(key.clone(), Value::String("<redacted>".to_string()));
                }
            }
            Value::Object(out)
        }
        _ => Value::String("<redacted>".to_string()),
    };
    serde_json::to_string(&redacted).unwrap_or_else(|_| "\"<redacted>\"".to_string())
}

fn redact_known_value(value: &Value) -> Value {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => value.clone(),
        Value::String(s) => Value::String(sanitize_reload_text(s)),
        Value::Array(items) => Value::Array(items.iter().map(redact_known_value).collect()),
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, _) in map {
                out.insert(k.clone(), Value::String("<redacted>".to_string()));
            }
            Value::Object(out)
        }
    }
}

/// Builds a redacted `UnknownWireDiagnostic` combining both envelope-level `diagnostics`
/// (from `decode_strict`) and payload-level `unknown_fields` on a reload SSE event
/// (`reload_queued` or `reload_completed`). Returns `(Some(diagnostic), merged_field_paths)`
/// if any unknown fields or envelope diagnostics were present.
pub fn redact_reload_event_diagnostics(
    wire_type: &str,
    emitted_at: Option<String>,
    envelope_diagnostics: &[UnknownWireDiagnostic],
    payload_unknown_fields: &BTreeMap<String, Value>,
) -> (Option<UnknownWireDiagnostic>, Vec<String>) {
    let mut paths: Vec<String> = payload_unknown_fields.keys().cloned().collect();
    let mut has_any_diag = !payload_unknown_fields.is_empty();

    for diag in envelope_diagnostics {
        has_any_diag = true;
        for path in &diag.unhandled_field_paths {
            // If `decode_strict` reported `event.<key>` and `<key>` is already in
            // `payload_unknown_fields`, avoid duplicate entries for the same field.
            if let Some(stripped) = path.strip_prefix("event.") {
                if payload_unknown_fields.contains_key(stripped) {
                    continue;
                }
            }
            paths.push(path.clone());
        }
    }

    paths.sort();
    paths.dedup();

    if !has_any_diag {
        return (None, Vec::new());
    }

    let mut map = Map::new();
    map.insert("type".to_string(), Value::String(wire_type.to_string()));
    for path in &paths {
        map.insert(path.clone(), Value::String("<redacted>".to_string()));
    }
    let raw_json = serde_json::to_string(&Value::Object(map))
        .unwrap_or_else(|_| "\"<redacted>\"".to_string());

    let diag = if paths.is_empty() {
        UnknownWireDiagnostic::decode_error(
            WireStreamKind::DaemonEvent,
            Some(wire_type.to_string()),
            emitted_at,
            raw_json,
        )
    } else {
        UnknownWireDiagnostic::unhandled_fields(
            WireStreamKind::DaemonEvent,
            Some(wire_type.to_string()),
            emitted_at,
            paths.clone(),
            raw_json,
        )
    };
    (Some(diag), paths)
}

/// Builds a redacted `UnknownWireDiagnostic` for unknown fields on an outer reload SSE event
/// (`reload_queued` or `reload_completed`).
pub fn redact_unknown_reload_event_diagnostic(
    wire_type: &str,
    emitted_at: Option<String>,
    unknown_fields: &BTreeMap<String, Value>,
) -> UnknownWireDiagnostic {
    let paths: Vec<String> = unknown_fields.keys().cloned().collect();
    let mut map = Map::new();
    map.insert("type".to_string(), Value::String(wire_type.to_string()));
    for key in unknown_fields.keys() {
        map.insert(key.clone(), Value::String("<redacted>".to_string()));
    }
    let raw_json = serde_json::to_string(&Value::Object(map))
        .unwrap_or_else(|_| "\"<redacted>\"".to_string());
    UnknownWireDiagnostic::unhandled_fields(
        WireStreamKind::DaemonEvent,
        Some(wire_type.to_string()),
        emitted_at,
        paths,
        raw_json,
    )
}

/// Builds a redacted `UnknownWireDiagnostic` when a `reload_completed.response` payload fails
/// strict Polytoken v0.10.4 validation.
pub fn redact_reload_decode_diagnostic(
    stream: WireStreamKind,
    wire_type: &str,
    emitted_at: Option<String>,
    raw_value: &Value,
) -> UnknownWireDiagnostic {
    let raw_json = redact_reload_wire_json(raw_value, KNOWN_RELOAD_RESPONSE_KEYS);
    UnknownWireDiagnostic::decode_error(
        stream,
        Some(wire_type.to_string()),
        emitted_at,
        raw_json,
    )
}

/// Strictly parses a Polytoken v0.10.4 `ReloadResponse` from either `POST /reload` or
/// `reload_completed.response`.
///
/// - Requires the four mandatory boolean fields (`facets_changed`, `hooks_changed`,
///   `permissions_changed`, `context_files_reloaded`). Never fabricates success on missing fields.
/// - Validates types of all known optional fields.
/// - Sanitizes `failed_details` so secrets/config fragments cannot leak.
/// - Surfaces any unknown fields as redacted `UnknownWireDiagnostic` entries AND records
///   their field names in `response.unknown_fields`.
pub fn parse_reload_response(
    value: &Value,
    stream: WireStreamKind,
    wire_type: &str,
    emitted_at: Option<String>,
) -> Result<Fetched<ReloadDaemonResponse>, ClientError> {
    let map = value.as_object().ok_or_else(|| {
        ClientError::Decode("reload response must be a JSON object".to_string())
    })?;

    let facets_changed = require_bool(map, "facets_changed")?;
    let hooks_changed = require_bool(map, "hooks_changed")?;
    let permissions_changed = require_bool(map, "permissions_changed")?;
    let context_files_reloaded = require_bool(map, "context_files_reloaded")?;

    let queued = optional_bool(map, "queued")?;
    let extensions_changed = optional_bool(map, "extensions_changed")?;
    let subagents_changed = optional_bool(map, "subagents_changed")?;
    let skills_changed = optional_bool(map, "skills_changed")?;
    let mcp_servers_changed = optional_bool(map, "mcp_servers_changed")?;
    let permission_monitor_changed = optional_bool(map, "permission_monitor_changed")?;
    let plugins_changed = optional_bool(map, "plugins_changed")?;
    let plugins_deferred = optional_bool(map, "plugins_deferred")?;

    let failed = optional_string_vec(map, "failed")?;
    let failed_details = optional_string_vec(map, "failed_details")?
        .into_iter()
        .map(|entry| sanitize_reload_text(&entry))
        .filter(|entry| !entry.is_empty())
        .collect::<Vec<_>>();

    let resulting_cursor = optional_string(map, "resulting_cursor")?;
    let target_revision = optional_string(map, "target_revision")?;

    let mut unknown_fields = map
        .keys()
        .filter(|key| !KNOWN_RELOAD_RESPONSE_KEYS.contains(&key.as_str()))
        .cloned()
        .collect::<Vec<_>>();
    unknown_fields.sort();
    unknown_fields.dedup();

    let mut diagnostics = Vec::new();
    if !unknown_fields.is_empty() {
        let raw_json = redact_reload_wire_json(value, KNOWN_RELOAD_RESPONSE_KEYS);
        diagnostics.push(UnknownWireDiagnostic::unhandled_fields(
            stream,
            Some(wire_type.to_string()),
            emitted_at,
            unknown_fields.clone(),
            raw_json,
        ));
    }

    Ok(Fetched {
        value: ReloadDaemonResponse {
            queued,
            facets_changed,
            hooks_changed,
            permissions_changed,
            context_files_reloaded,
            extensions_changed,
            subagents_changed,
            skills_changed,
            mcp_servers_changed,
            permission_monitor_changed,
            plugins_changed,
            plugins_deferred,
            failed,
            failed_details,
            resulting_cursor,
            target_revision,
            unknown_fields,
        },
        diagnostics,
    })
}

fn require_bool(map: &Map<String, Value>, field: &str) -> Result<bool, ClientError> {
    match map.get(field) {
        Some(Value::Bool(b)) => Ok(*b),
        Some(_) => Err(ClientError::Decode(format!(
            "reload response field `{field}` must be a boolean"
        ))),
        None => Err(ClientError::Decode(format!(
            "reload response is missing required field `{field}`"
        ))),
    }
}

fn optional_bool(map: &Map<String, Value>, field: &str) -> Result<bool, ClientError> {
    match map.get(field) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(b)) => Ok(*b),
        Some(_) => Err(ClientError::Decode(format!(
            "reload response field `{field}` must be a boolean"
        ))),
    }
}

fn optional_string(map: &Map<String, Value>, field: &str) -> Result<Option<String>, ClientError> {
    match map.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(ClientError::Decode(format!(
            "reload response field `{field}` must be a string"
        ))),
    }
}

fn optional_string_vec(map: &Map<String, Value>, field: &str) -> Result<Vec<String>, ClientError> {
    match map.get(field) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let s = item.as_str().ok_or_else(|| {
                    ClientError::Decode(format!(
                        "reload response field `{field}` must contain only strings"
                    ))
                })?;
                out.push(s.to_string());
            }
            Ok(out)
        }
        Some(_) => Err(ClientError::Decode(format!(
            "reload response field `{field}` must be an array of strings"
        ))),
    }
}

pub fn reload_status_reloading() -> SessionReloadStatus {
    SessionReloadStatus {
        phase: SessionReloadPhase::Reloading,
        label: LABEL_RELOADING.to_string(),
        detail: "Applying daemon configuration changes.".to_string(),
        failed: Vec::new(),
        failed_details: Vec::new(),
        deferred: false,
        unknown_fields: Vec::new(),
        can_retry: false,
    }
}

pub fn reload_status_waiting_for_idle(detail: impl Into<String>) -> SessionReloadStatus {
    SessionReloadStatus {
        phase: SessionReloadPhase::WaitingForIdle,
        label: LABEL_WAITING_FOR_IDLE.to_string(),
        detail: detail.into(),
        failed: Vec::new(),
        failed_details: Vec::new(),
        deferred: false,
        unknown_fields: Vec::new(),
        can_retry: false,
    }
}

/// Computes the truthful header reload status from a parsed `ReloadDaemonResponse` and any
/// associated unknown-wire diagnostics. Returns `None` ONLY on verified clean completion.
pub fn reload_status_from_response(
    response: &ReloadDaemonResponse,
    extra_unknown_fields: &[String],
) -> Option<SessionReloadStatus> {
    let mut unknown = response.unknown_fields.clone();
    unknown.extend(extra_unknown_fields.iter().cloned());
    unknown.sort();
    unknown.dedup();

    if !unknown.is_empty() {
        return Some(SessionReloadStatus {
            phase: SessionReloadPhase::NeedsAttention,
            label: LABEL_NEEDS_ATTENTION.to_string(),
            detail: format!(
                "Daemon returned unexpected reload fields ({}). Reload outcome could not be fully verified.",
                unknown.join(", ")
            ),
            failed: response.failed.clone(),
            failed_details: response.failed_details.clone(),
            deferred: response.plugins_deferred,
            unknown_fields: unknown,
            can_retry: true,
        });
    }

    if response.queued {
        return Some(reload_status_waiting_for_idle(
            "Reload queued; waiting for the current turn or active work to finish.",
        ));
    }

    if !response.failed.is_empty() || response.plugins_deferred {
        let mut parts = Vec::new();
        if !response.failed.is_empty() {
            parts.push(format!(
                "Failed to reload: {}.",
                response.failed.join(", ")
            ));
        }
        if response.plugins_deferred {
            parts.push(
                "Plugin reload was deferred while another plugin pass was in flight. Reload again once it settles."
                    .to_string(),
            );
        }
        return Some(SessionReloadStatus {
            phase: SessionReloadPhase::NeedsAttention,
            label: LABEL_NEEDS_ATTENTION.to_string(),
            detail: parts.join(" "),
            failed: response.failed.clone(),
            failed_details: response.failed_details.clone(),
            deferred: response.plugins_deferred,
            unknown_fields: Vec::new(),
            can_retry: true,
        });
    }

    None
}

pub fn reload_status_from_error(err: &ClientError) -> SessionReloadStatus {
    match err {
        ClientError::OperationConflict { code, .. } if code == "reload_already_queued" => {
            reload_status_waiting_for_idle(
                "A config reload is already queued and waiting for the daemon to become idle.",
            )
        }
        ClientError::OperationConflict { code, message, .. }
            if code == "reload_blocked_queued_input" =>
        {
            let safe = sanitize_reload_text(message);
            SessionReloadStatus {
                phase: SessionReloadPhase::NeedsAttention,
                label: LABEL_NEEDS_ATTENTION.to_string(),
                detail: if safe.is_empty() {
                    "Reload is blocked while queued user input is pending.".to_string()
                } else {
                    safe
                },
                failed: Vec::new(),
                failed_details: Vec::new(),
                deferred: false,
                unknown_fields: Vec::new(),
                can_retry: true,
            }
        }
        ClientError::OperationConflict { code, message, .. } if code == "turn_in_flight" => {
            let safe = sanitize_reload_text(message);
            SessionReloadStatus {
                phase: SessionReloadPhase::NeedsAttention,
                label: LABEL_NEEDS_ATTENTION.to_string(),
                detail: if safe.is_empty() {
                    "Reload could not start while a turn is in flight.".to_string()
                } else {
                    safe
                },
                failed: Vec::new(),
                failed_details: Vec::new(),
                deferred: false,
                unknown_fields: Vec::new(),
                can_retry: true,
            }
        }
        ClientError::Decode(msg) => SessionReloadStatus {
            phase: SessionReloadPhase::NeedsAttention,
            label: LABEL_NEEDS_ATTENTION.to_string(),
            detail: format!(
                "Daemon returned an invalid reload response: {}",
                sanitize_reload_text(msg)
            ),
            failed: Vec::new(),
            failed_details: Vec::new(),
            deferred: false,
            unknown_fields: Vec::new(),
            can_retry: true,
        },
        ClientError::Http { message, .. } | ClientError::OperationConflict { message, .. } => {
            let safe = sanitize_reload_text(message);
            SessionReloadStatus {
                phase: SessionReloadPhase::NeedsAttention,
                label: LABEL_NEEDS_ATTENTION.to_string(),
                detail: if safe.is_empty() {
                    "Config reload failed.".to_string()
                } else {
                    safe
                },
                failed: Vec::new(),
                failed_details: Vec::new(),
                deferred: false,
                unknown_fields: Vec::new(),
                can_retry: true,
            }
        }
        ClientError::Unauthorized(_) => SessionReloadStatus {
            phase: SessionReloadPhase::NeedsAttention,
            label: LABEL_NEEDS_ATTENTION.to_string(),
            detail: "Daemon rejected reload authorization.".to_string(),
            failed: Vec::new(),
            failed_details: Vec::new(),
            deferred: false,
            unknown_fields: Vec::new(),
            can_retry: true,
        },
        ClientError::ResyncRequired { .. } | ClientError::Transport(_) => SessionReloadStatus {
            phase: SessionReloadPhase::NeedsAttention,
            label: LABEL_NEEDS_ATTENTION.to_string(),
            detail: "Could not confirm config reload with the daemon.".to_string(),
            failed: Vec::new(),
            failed_details: Vec::new(),
            deferred: false,
            unknown_fields: Vec::new(),
            can_retry: true,
        },
    }
}

pub fn reload_status_from_unknown_event(
    wire_type: &str,
    unknown_fields: Vec<String>,
) -> SessionReloadStatus {
    SessionReloadStatus {
        phase: SessionReloadPhase::NeedsAttention,
        label: LABEL_NEEDS_ATTENTION.to_string(),
        detail: format!(
            "Daemon emitted unexpected fields on `{wire_type}` ({}). Reload state needs attention.",
            unknown_fields.join(", ")
        ),
        failed: Vec::new(),
        failed_details: Vec::new(),
        deferred: false,
        unknown_fields,
        can_retry: true,
    }
}

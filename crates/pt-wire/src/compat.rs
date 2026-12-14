use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::path::Path;
use std::process::Command;

use serde_json::Value;
use thiserror::Error;

use crate::generated::{
    builtin_slash_command_catalog, builtin_tool_docs_catalog, builtin_tui_actions,
    DAEMON_EVENT_SCHEMAS, DAEMON_OPENAPI_ROUTES, FLEET_EVENT_SCHEMAS, OUTPOST_OPENAPI_ROUTES,
    SSE_ENVELOPE_SCHEMA, SYNC_ENVELOPE_SCHEMA, SYNC_RECORD_SCHEMAS, TARGET_POLYTOKEN_VERSION,
};
use crate::types::{
    RouteSpec, SlashCommandCatalog, ToolDocsCatalog, TuiActionMeta, VariantSchemaSpec,
};

#[derive(Debug, Error)]
pub enum CompatError {
    #[error("I/O error while reading {context}: {source}")]
    Io {
        context: String,
        #[source]
        source: std::io::Error,
    },
    #[error("command `{command}` failed with status {status}: {stderr}")]
    CommandFailed {
        command: String,
        status: String,
        stderr: String,
    },
    #[error("JSON parse error in {context}: {source}")]
    Json {
        context: String,
        #[source]
        source: serde_json::Error,
    },
    #[error("invalid schema structure in {context}: {detail}")]
    SchemaShape { context: String, detail: String },
}

/// Raw JSON payloads for all 8 machine-readable Polytoken metadata/schema exports.
#[derive(Debug, Clone)]
pub struct LoadedSchemas {
    pub source_label: String,
    pub binary_version: Option<String>,
    pub openapi: Value,
    pub outpost_openapi: Value,
    pub sync_event_schema: Value,
    pub event_schema: Value,
    pub fleet_event_schema: Value,
    pub tools: Value,
    pub slash_commands: Value,
    pub tui_command_actions: Value,
}

impl LoadedSchemas {
    pub fn from_dir(dir: &Path) -> Result<Self, CompatError> {
        let read_json = |filename: &str| -> Result<Value, CompatError> {
            let full = dir.join(filename);
            let bytes = std::fs::read(&full).map_err(|source| CompatError::Io {
                context: full.display().to_string(),
                source,
            })?;
            serde_json::from_slice(&bytes).map_err(|source| CompatError::Json {
                context: full.display().to_string(),
                source,
            })
        };

        Ok(Self {
            source_label: format!("schemas-dir:{}", dir.display()),
            binary_version: None,
            openapi: read_json("openapi.json")?,
            outpost_openapi: read_json("outpost-openapi.json")?,
            sync_event_schema: read_json("sync-event-schema.json")?,
            event_schema: read_json("event-schema.json")?,
            fleet_event_schema: read_json("fleet-event-schema.json")?,
            tools: read_json("tools.json")?,
            slash_commands: read_json("slash-commands.json")?,
            tui_command_actions: read_json("tui-command-actions.json")?,
        })
    }

    pub fn from_polytoken_bin(bin: &Path) -> Result<Self, CompatError> {
        let version_out = Command::new(bin)
            .arg("--version")
            .output()
            .map_err(|source| CompatError::Io {
                context: format!("{} --version", bin.display()),
                source,
            })?;
        if !version_out.status.success() {
            return Err(CompatError::CommandFailed {
                command: format!("{} --version", bin.display()),
                status: version_out.status.to_string(),
                stderr: String::from_utf8_lossy(&version_out.stderr)
                    .trim()
                    .to_string(),
            });
        }
        let version_line = String::from_utf8_lossy(&version_out.stdout)
            .trim()
            .to_string();

        let run_print = |subcmd: &str| -> Result<Value, CompatError> {
            let cmd_label = format!("{} print {subcmd} --format json", bin.display());
            let out = Command::new(bin)
                .args(["print", subcmd, "--format", "json"])
                .output()
                .map_err(|source| CompatError::Io {
                    context: cmd_label.clone(),
                    source,
                })?;
            if !out.status.success() {
                return Err(CompatError::CommandFailed {
                    command: cmd_label,
                    status: out.status.to_string(),
                    stderr: String::from_utf8_lossy(&out.stderr).trim().to_string(),
                });
            }
            serde_json::from_slice(&out.stdout).map_err(|source| CompatError::Json {
                context: cmd_label,
                source,
            })
        };

        Ok(Self {
            source_label: format!("binary:{}", bin.display()),
            binary_version: Some(version_line),
            openapi: run_print("openapi")?,
            outpost_openapi: run_print("outpost-openapi")?,
            sync_event_schema: run_print("sync-event-schema")?,
            event_schema: run_print("event-schema")?,
            fleet_event_schema: run_print("fleet-event-schema")?,
            tools: run_print("tools")?,
            slash_commands: run_print("slash-commands")?,
            tui_command_actions: run_print("tui-command-actions")?,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DriftKind {
    Added,
    Removed,
    Changed,
}

impl DriftKind {
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Added => "ADDED",
            Self::Removed => "REMOVED",
            Self::Changed => "CHANGED",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DriftItem {
    pub domain: &'static str,
    pub kind: DriftKind,
    pub item: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DomainSummary {
    pub domain: &'static str,
    pub expected_count: usize,
    pub live_count: usize,
    pub drift_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompatReport {
    pub source_label: String,
    pub binary_version: Option<String>,
    pub target_version: &'static str,
    pub domains: Vec<DomainSummary>,
    pub drifts: Vec<DriftItem>,
}

impl CompatReport {
    pub fn is_compatible(&self) -> bool {
        self.drifts.is_empty()
    }

    pub fn format_human(&self) -> String {
        let mut out = String::new();
        let _ = writeln!(
            out,
            "pt-check-compat report (target Polytoken {}, source: {}{})",
            self.target_version,
            self.source_label,
            self.binary_version
                .as_deref()
                .map(|v| format!(", live: {v}"))
                .unwrap_or_default()
        );
        for d in &self.domains {
            let status = if d.drift_count == 0 { "OK" } else { "DRIFT" };
            let _ = writeln!(
                out,
                "  [{status:5}] {:24} registered={:<3} live={:<3} drifts={}",
                d.domain, d.expected_count, d.live_count, d.drift_count
            );
        }
        if self.drifts.is_empty() {
            let _ = writeln!(out, "Result: No inventory drift detected.");
        } else {
            let _ = writeln!(
                out,
                "Result: FAILED with {} wire drift item(s):",
                self.drifts.len()
            );
            for drift in &self.drifts {
                let _ = writeln!(
                    out,
                    "  - [{} {}] {}: {}",
                    drift.domain,
                    drift.kind.as_str(),
                    drift.item,
                    drift.detail
                );
            }
        }
        out
    }
}

/// Runs a 100% bidirectional parity check between `pt-wire`'s registered inventory
/// and the 8 live Polytoken JSON schemas.
pub fn check_compatibility(schemas: &LoadedSchemas) -> Result<CompatReport, CompatError> {
    let mut domains = Vec::new();
    let mut drifts = Vec::new();

    // 1. Daemon OpenAPI routes + SseEnvelope
    {
        let start = drifts.len();
        let live_routes = extract_openapi_routes("openapi.json", &schemas.openapi)?;
        compare_routes(
            "daemon_routes",
            DAEMON_OPENAPI_ROUTES,
            &live_routes,
            &mut drifts,
        );

        let sse_schema = schemas
            .openapi
            .pointer("/components/schemas/SseEnvelope")
            .ok_or_else(|| CompatError::SchemaShape {
                context: "openapi.json".to_string(),
                detail: "missing /components/schemas/SseEnvelope".to_string(),
            })?;
        compare_single_object_schema(
            "daemon_routes",
            "SseEnvelope",
            &SSE_ENVELOPE_SCHEMA,
            sse_schema,
            &mut drifts,
        )?;

        domains.push(DomainSummary {
            domain: "daemon_routes",
            expected_count: DAEMON_OPENAPI_ROUTES.len(),
            live_count: live_routes.len(),
            drift_count: drifts.len() - start,
        });
    }

    // 2. Outpost OpenAPI routes
    {
        let start = drifts.len();
        let live_routes =
            extract_openapi_routes("outpost-openapi.json", &schemas.outpost_openapi)?;
        compare_routes(
            "outpost_routes",
            OUTPOST_OPENAPI_ROUTES,
            &live_routes,
            &mut drifts,
        );
        domains.push(DomainSummary {
            domain: "outpost_routes",
            expected_count: OUTPOST_OPENAPI_ROUTES.len(),
            live_count: live_routes.len(),
            drift_count: drifts.len() - start,
        });
    }

    // 3. Sync records (39 SyncRecordKindV1 variants + SyncRecordV1 envelope)
    {
        let start = drifts.len();
        compare_single_object_schema(
            "sync_records",
            "SyncRecordV1",
            &SYNC_ENVELOPE_SCHEMA,
            &schemas.sync_event_schema,
            &mut drifts,
        )?;
        let one_of = schemas
            .sync_event_schema
            .pointer("/$defs/SyncRecordKindV1/oneOf")
            .and_then(Value::as_array)
            .ok_or_else(|| CompatError::SchemaShape {
                context: "sync-event-schema.json".to_string(),
                detail: "missing /$defs/SyncRecordKindV1/oneOf".to_string(),
            })?;
        let live_variants = extract_tagged_variants("sync-event-schema.json", one_of)?;
        compare_variants(
            "sync_records",
            SYNC_RECORD_SCHEMAS,
            &live_variants,
            &mut drifts,
        );
        domains.push(DomainSummary {
            domain: "sync_records",
            expected_count: SYNC_RECORD_SCHEMAS.len(),
            live_count: live_variants.len(),
            drift_count: drifts.len() - start,
        });
    }

    // 4. Daemon events (82 DaemonEvent variants)
    {
        let start = drifts.len();
        let one_of = schemas
            .event_schema
            .get("oneOf")
            .and_then(Value::as_array)
            .ok_or_else(|| CompatError::SchemaShape {
                context: "event-schema.json".to_string(),
                detail: "missing top-level oneOf".to_string(),
            })?;
        let live_variants = extract_tagged_variants("event-schema.json", one_of)?;
        compare_variants(
            "daemon_events",
            DAEMON_EVENT_SCHEMAS,
            &live_variants,
            &mut drifts,
        );
        domains.push(DomainSummary {
            domain: "daemon_events",
            expected_count: DAEMON_EVENT_SCHEMAS.len(),
            live_count: live_variants.len(),
            drift_count: drifts.len() - start,
        });
    }

    // 5. Fleet events (FleetEventV1 variants)
    {
        let start = drifts.len();
        let one_of = schemas
            .fleet_event_schema
            .get("oneOf")
            .and_then(Value::as_array)
            .ok_or_else(|| CompatError::SchemaShape {
                context: "fleet-event-schema.json".to_string(),
                detail: "missing top-level oneOf".to_string(),
            })?;
        let live_variants = extract_tagged_variants("fleet-event-schema.json", one_of)?;
        compare_variants(
            "fleet_events",
            FLEET_EVENT_SCHEMAS,
            &live_variants,
            &mut drifts,
        );
        domains.push(DomainSummary {
            domain: "fleet_events",
            expected_count: FLEET_EVENT_SCHEMAS.len(),
            live_count: live_variants.len(),
            drift_count: drifts.len() - start,
        });
    }

    // 6. Built-in tools
    {
        let start = drifts.len();
        let expected = builtin_tool_docs_catalog();
        let live: ToolDocsCatalog =
            serde_json::from_value(schemas.tools.clone()).map_err(|source| CompatError::Json {
                context: "tools.json".to_string(),
                source,
            })?;
        compare_tools(&expected, &live, &mut drifts);
        domains.push(DomainSummary {
            domain: "builtin_tools",
            expected_count: expected.tools.len(),
            live_count: live.tools.len(),
            drift_count: drifts.len() - start,
        });
    }

    // 7. Slash commands
    {
        let start = drifts.len();
        let expected = builtin_slash_command_catalog();
        let live: SlashCommandCatalog = serde_json::from_value(schemas.slash_commands.clone())
            .map_err(|source| CompatError::Json {
                context: "slash-commands.json".to_string(),
                source,
            })?;
        compare_slash_commands(&expected, &live, &mut drifts);
        domains.push(DomainSummary {
            domain: "slash_commands",
            expected_count: expected.commands.len(),
            live_count: live.commands.len(),
            drift_count: drifts.len() - start,
        });
    }

    // 8. TUI command actions
    {
        let start = drifts.len();
        let expected = builtin_tui_actions();
        let live: Vec<TuiActionMeta> = serde_json::from_value(schemas.tui_command_actions.clone())
            .map_err(|source| CompatError::Json {
                context: "tui-command-actions.json".to_string(),
                source,
            })?;
        compare_tui_actions(&expected, &live, &mut drifts);
        domains.push(DomainSummary {
            domain: "tui_command_actions",
            expected_count: expected.len(),
            live_count: live.len(),
            drift_count: drifts.len() - start,
        });
    }

    Ok(CompatReport {
        source_label: schemas.source_label.clone(),
        binary_version: schemas.binary_version.clone(),
        target_version: TARGET_POLYTOKEN_VERSION,
        domains,
        drifts,
    })
}

#[derive(Debug, Clone)]
struct LiveVariantSpec {
    properties: BTreeSet<String>,
    required: BTreeSet<String>,
}

fn extract_openapi_routes(
    context: &str,
    openapi: &Value,
) -> Result<BTreeMap<(String, String), String>, CompatError> {
    let paths = openapi
        .get("paths")
        .and_then(Value::as_object)
        .ok_or_else(|| CompatError::SchemaShape {
            context: context.to_string(),
            detail: "missing top-level `paths` object".to_string(),
        })?;

    let valid_methods = ["get", "post", "put", "delete", "patch", "head", "options"];
    let mut out = BTreeMap::new();
    for (path, methods_val) in paths {
        let Some(methods_obj) = methods_val.as_object() else {
            continue;
        };
        for (method, op_val) in methods_obj {
            if valid_methods.contains(&method.to_ascii_lowercase().as_str()) {
                let op_id = op_val
                    .get("operationId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                out.insert((method.to_ascii_uppercase(), path.clone()), op_id);
            }
        }
    }
    Ok(out)
}

fn compare_routes(
    domain: &'static str,
    expected: &[RouteSpec],
    live: &BTreeMap<(String, String), String>,
    drifts: &mut Vec<DriftItem>,
) {
    let expected_map: BTreeMap<(String, String), &str> = expected
        .iter()
        .map(|r| ((r.method.to_string(), r.path.to_string()), r.operation_id))
        .collect();

    for (key, live_op_id) in live {
        let label = format!("{} {}", key.0, key.1);
        match expected_map.get(key) {
            None => drifts.push(DriftItem {
                domain,
                kind: DriftKind::Added,
                item: label,
                detail: format!("new route in live schema (operationId={live_op_id:?})"),
            }),
            Some(exp_op_id) if *exp_op_id != live_op_id => drifts.push(DriftItem {
                domain,
                kind: DriftKind::Changed,
                item: label,
                detail: format!("operationId changed from {exp_op_id:?} to {live_op_id:?}"),
            }),
            Some(_) => {}
        }
    }

    for (key, exp_op_id) in &expected_map {
        if !live.contains_key(key) {
            drifts.push(DriftItem {
                domain,
                kind: DriftKind::Removed,
                item: format!("{} {}", key.0, key.1),
                detail: format!("registered route missing from live schema (operationId={exp_op_id:?})"),
            });
        }
    }
}

fn compare_single_object_schema(
    domain: &'static str,
    name: &str,
    expected: &VariantSchemaSpec,
    live_obj: &Value,
    drifts: &mut Vec<DriftItem>,
) -> Result<(), CompatError> {
    let props_obj = live_obj
        .get("properties")
        .and_then(Value::as_object)
        .ok_or_else(|| CompatError::SchemaShape {
            context: name.to_string(),
            detail: "missing `properties` object".to_string(),
        })?;
    let live_props: BTreeSet<String> = props_obj.keys().cloned().collect();
    let live_req: BTreeSet<String> = live_obj
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();

    compare_property_sets(
        domain,
        name,
        expected,
        &LiveVariantSpec {
            properties: live_props,
            required: live_req,
        },
        drifts,
    );
    Ok(())
}

fn extract_tagged_variants(
    context: &str,
    one_of: &[Value],
) -> Result<BTreeMap<String, LiveVariantSpec>, CompatError> {
    let mut out = BTreeMap::new();
    for entry in one_of {
        let props_obj = entry
            .get("properties")
            .and_then(Value::as_object)
            .ok_or_else(|| CompatError::SchemaShape {
                context: context.to_string(),
                detail: "variant in oneOf missing `properties`".to_string(),
            })?;
        let wire_type = props_obj
            .get("type")
            .and_then(|t| t.get("const"))
            .and_then(Value::as_str)
            .ok_or_else(|| CompatError::SchemaShape {
                context: context.to_string(),
                detail: "variant in oneOf missing `properties.type.const`".to_string(),
            })?;
        let properties: BTreeSet<String> = props_obj.keys().cloned().collect();
        let required: BTreeSet<String> = entry
            .get("required")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        out.insert(
            wire_type.to_string(),
            LiveVariantSpec {
                properties,
                required,
            },
        );
    }
    Ok(out)
}

fn compare_variants(
    domain: &'static str,
    expected: &[VariantSchemaSpec],
    live: &BTreeMap<String, LiveVariantSpec>,
    drifts: &mut Vec<DriftItem>,
) {
    let expected_map: BTreeMap<&str, &VariantSchemaSpec> =
        expected.iter().map(|v| (v.wire_type, v)).collect();

    for (wire_type, live_spec) in live {
        match expected_map.get(wire_type.as_str()) {
            None => drifts.push(DriftItem {
                domain,
                kind: DriftKind::Added,
                item: wire_type.clone(),
                detail: format!(
                    "new variant in live schema with properties {:?}",
                    live_spec.properties
                ),
            }),
            Some(exp_spec) => {
                compare_property_sets(domain, wire_type, exp_spec, live_spec, drifts);
            }
        }
    }

    for wire_type in expected_map.keys() {
        if !live.contains_key(*wire_type) {
            drifts.push(DriftItem {
                domain,
                kind: DriftKind::Removed,
                item: (*wire_type).to_string(),
                detail: "registered variant missing from live schema".to_string(),
            });
        }
    }
}

fn compare_property_sets(
    domain: &'static str,
    item_name: &str,
    exp_spec: &VariantSchemaSpec,
    live_spec: &LiveVariantSpec,
    drifts: &mut Vec<DriftItem>,
) {
    let exp_props: BTreeSet<String> = exp_spec
        .properties
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    let exp_req: BTreeSet<String> = exp_spec.required.iter().map(|s| (*s).to_string()).collect();

    for added_prop in live_spec.properties.difference(&exp_props) {
        drifts.push(DriftItem {
            domain,
            kind: DriftKind::Added,
            item: format!("{item_name}.{added_prop}"),
            detail: "new property added in live schema".to_string(),
        });
    }
    for removed_prop in exp_props.difference(&live_spec.properties) {
        drifts.push(DriftItem {
            domain,
            kind: DriftKind::Removed,
            item: format!("{item_name}.{removed_prop}"),
            detail: "registered property removed in live schema".to_string(),
        });
    }
    if exp_req != live_spec.required {
        let added_req: Vec<_> = live_spec
            .required
            .difference(&exp_req)
            .filter(|p| exp_props.contains(*p))
            .cloned()
            .collect();
        let removed_req: Vec<_> = exp_req
            .difference(&live_spec.required)
            .filter(|p| live_spec.properties.contains(*p))
            .cloned()
            .collect();
        if !added_req.is_empty() || !removed_req.is_empty() {
            drifts.push(DriftItem {
                domain,
                kind: DriftKind::Changed,
                item: format!("{item_name} (required)"),
                detail: format!(
                    "required set changed (newly_required={added_req:?}, newly_optional={removed_req:?})"
                ),
            });
        }
    }
}

fn compare_tools(expected: &ToolDocsCatalog, live: &ToolDocsCatalog, drifts: &mut Vec<DriftItem>) {
    let exp_cats: BTreeMap<&str, &str> = expected
        .categories
        .iter()
        .map(|c| (c.id.as_str(), c.title.as_str()))
        .collect();
    let live_cats: BTreeMap<&str, &str> = live
        .categories
        .iter()
        .map(|c| (c.id.as_str(), c.title.as_str()))
        .collect();
    for (id, title) in &live_cats {
        match exp_cats.get(id) {
            None => drifts.push(DriftItem {
                domain: "builtin_tools",
                kind: DriftKind::Added,
                item: format!("category:{id}"),
                detail: format!("new tool category {title:?}"),
            }),
            Some(exp_title) if exp_title != title => drifts.push(DriftItem {
                domain: "builtin_tools",
                kind: DriftKind::Changed,
                item: format!("category:{id}"),
                detail: format!("category title changed from {exp_title:?} to {title:?}"),
            }),
            Some(_) => {}
        }
    }
    for id in exp_cats.keys() {
        if !live_cats.contains_key(id) {
            drifts.push(DriftItem {
                domain: "builtin_tools",
                kind: DriftKind::Removed,
                item: format!("category:{id}"),
                detail: "registered tool category missing from live catalog".to_string(),
            });
        }
    }

    let mut exp_names: BTreeMap<&str, (&str, Vec<&str>)> = BTreeMap::new();
    for entry in &expected.tools {
        let group: Vec<&str> = entry.names.iter().map(String::as_str).collect();
        for name in &entry.names {
            exp_names.insert(name.as_str(), (entry.category.as_str(), group.clone()));
        }
    }
    let mut live_names: BTreeMap<&str, (&str, Vec<&str>)> = BTreeMap::new();
    for entry in &live.tools {
        let group: Vec<&str> = entry.names.iter().map(String::as_str).collect();
        for name in &entry.names {
            live_names.insert(name.as_str(), (entry.category.as_str(), group.clone()));
        }
    }

    for (name, (cat, group)) in &live_names {
        match exp_names.get(name) {
            None => drifts.push(DriftItem {
                domain: "builtin_tools",
                kind: DriftKind::Added,
                item: (*name).to_string(),
                detail: format!("new built-in tool in category {cat:?}"),
            }),
            Some((exp_cat, exp_group)) if exp_cat != cat || exp_group != group => {
                drifts.push(DriftItem {
                    domain: "builtin_tools",
                    kind: DriftKind::Changed,
                    item: (*name).to_string(),
                    detail: format!(
                        "tool metadata changed from (category={exp_cat:?}, group={exp_group:?}) to (category={cat:?}, group={group:?})"
                    ),
                });
            }
            Some(_) => {}
        }
    }
    for name in exp_names.keys() {
        if !live_names.contains_key(name) {
            drifts.push(DriftItem {
                domain: "builtin_tools",
                kind: DriftKind::Removed,
                item: (*name).to_string(),
                detail: "registered built-in tool missing from live catalog".to_string(),
            });
        }
    }
}

fn compare_slash_commands(
    expected: &SlashCommandCatalog,
    live: &SlashCommandCatalog,
    drifts: &mut Vec<DriftItem>,
) {
    let exp_map: BTreeMap<&str, (&[String], &str)> = expected
        .commands
        .iter()
        .map(|c| {
            (
                c.canonical.as_str(),
                (c.aliases.as_slice(), c.category.as_str()),
            )
        })
        .collect();
    let live_map: BTreeMap<&str, (&[String], &str)> = live
        .commands
        .iter()
        .map(|c| {
            (
                c.canonical.as_str(),
                (c.aliases.as_slice(), c.category.as_str()),
            )
        })
        .collect();

    for (canon, (aliases, cat)) in &live_map {
        match exp_map.get(canon) {
            None => drifts.push(DriftItem {
                domain: "slash_commands",
                kind: DriftKind::Added,
                item: (*canon).to_string(),
                detail: format!("new slash command (category={cat:?}, aliases={aliases:?})"),
            }),
            Some((exp_aliases, exp_cat)) if exp_aliases != aliases || exp_cat != cat => {
                drifts.push(DriftItem {
                    domain: "slash_commands",
                    kind: DriftKind::Changed,
                    item: (*canon).to_string(),
                    detail: format!(
                        "slash command changed from (category={exp_cat:?}, aliases={exp_aliases:?}) to (category={cat:?}, aliases={aliases:?})"
                    ),
                });
            }
            Some(_) => {}
        }
    }
    for canon in exp_map.keys() {
        if !live_map.contains_key(canon) {
            drifts.push(DriftItem {
                domain: "slash_commands",
                kind: DriftKind::Removed,
                item: (*canon).to_string(),
                detail: "registered slash command missing from live catalog".to_string(),
            });
        }
    }
}

fn compare_tui_actions(
    expected: &[TuiActionMeta],
    live: &[TuiActionMeta],
    drifts: &mut Vec<DriftItem>,
) {
    let exp_map: BTreeMap<&str, &TuiActionMeta> =
        expected.iter().map(|a| (a.id.as_str(), a)).collect();
    let live_map: BTreeMap<&str, &TuiActionMeta> =
        live.iter().map(|a| (a.id.as_str(), a)).collect();

    for (id, live_act) in &live_map {
        match exp_map.get(id) {
            None => drifts.push(DriftItem {
                domain: "tui_command_actions",
                kind: DriftKind::Added,
                item: (*id).to_string(),
                detail: format!("new TUI command action {:?}", live_act.label),
            }),
            Some(exp_act)
                if exp_act.scopes != live_act.scopes
                    || exp_act.default_chords != live_act.default_chords
                    || exp_act.configurable != live_act.configurable =>
            {
                drifts.push(DriftItem {
                    domain: "tui_command_actions",
                    kind: DriftKind::Changed,
                    item: (*id).to_string(),
                    detail: format!(
                        "TUI action changed from (scopes={:?}, chords={:?}, configurable={}) to (scopes={:?}, chords={:?}, configurable={})",
                        exp_act.scopes,
                        exp_act.default_chords,
                        exp_act.configurable,
                        live_act.scopes,
                        live_act.default_chords,
                        live_act.configurable
                    ),
                });
            }
            Some(_) => {}
        }
    }
    for id in exp_map.keys() {
        if !live_map.contains_key(id) {
            drifts.push(DriftItem {
                domain: "tui_command_actions",
                kind: DriftKind::Removed,
                item: (*id).to_string(),
                detail: "registered TUI command action missing from live catalog".to_string(),
            });
        }
    }
}

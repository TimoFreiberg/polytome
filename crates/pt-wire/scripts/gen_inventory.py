#!/usr/bin/env python3
"""Deterministic Rust wire inventory & type generator for Polytoken 0.10.3.

Reads the 8 machine-readable JSON schemas exported via `polytoken print <cmd> --format json`
and emits `crates/pt-wire/src/generated.rs`.
"""

from __future__ import annotations

import argparse
import json
import pathlib
from typing import Any

RUST_KEYWORDS = {
    "as", "break", "const", "continue", "crate", "else", "enum", "extern",
    "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod",
    "move", "mut", "pub", "ref", "return", "self", "Self", "static", "struct",
    "super", "trait", "true", "type", "unsafe", "use", "where", "while",
    "async", "await", "dyn", "abstract", "become", "box", "do", "final",
    "macro", "override", "priv", "typeof", "unsized", "virtual", "yield", "try",
}

# Rich domain structs/enums defined in `crate::types` that implement `WireStrict`.
RICH_WIRE_STRICT_REFS: dict[str, str] = {
    "AskUserQuestionPayload": "AskUserQuestionPayload",
    "BlockDeltaPayload": "BlockDeltaPayload",
    "ClarificationOption": "ClarificationOption",
    "ContentBlockKind": "ContentBlockKind",
    "ContextUsageSnapshot": "ContextUsageSnapshot",
    "CurrentGoal": "CurrentGoal",
    "ExtensionContext": "ExtensionContext",
    "FleetCatalogV1": "FleetCatalogV1",
    "FleetProjectV1": "FleetProjectV1",
    "FleetSessionV1": "FleetSessionV1",
    "GoalProposalContext": "GoalProposalContext",
    "InterrogativeType": "InterrogativeType",
    "PermissionCandidateRuleContext": "PermissionCandidateRuleContext",
    "PermissionClassifierUnsureReportV1": "PermissionClassifierUnsureReportV1",
    "PermissionToolCallContext": "PermissionToolCallContext",
    "PlanHandoffContext": "PlanHandoffContext",
    "PluginEvent": "PluginEvent",
    "PluginHealthSnapshot": "PluginHealthSnapshot",
    "PublicBlockV1": "PublicBlockV1",
    "PublicInterrogativePreviewV1": "PublicInterrogativePreviewV1",
    "PublicQueuedInputV1": "PublicQueuedInputV1",
}

# Rich domain enums/types defined in `crate::types` that do not carry nested unknown fields.
RICH_PLAIN_REFS: dict[str, str] = {
    "ServiceState": "ServiceState",
}


def snake_to_pascal(name: str) -> str:
    return "".join(part.capitalize() for part in name.split("_") if part)


def rust_ident(name: str) -> tuple[str, str | None]:
    if name in RUST_KEYWORDS:
        return f"r#{name}", name
    return name, None


def rust_str_lit(s: str) -> str:
    return json.dumps(s)


def resolve_scalar_or_ref(
    schema: Any,
    defs: dict[str, Any],
) -> tuple[str, bool, bool]:
    """Returns `(rust_type, is_nullable_in_schema, implements_wire_strict)`."""
    if isinstance(schema, bool):
        return ("Value", True, False)

    if "$ref" in schema:
        ref_name = schema["$ref"].split("/")[-1]
        if ref_name in RICH_WIRE_STRICT_REFS:
            return (RICH_WIRE_STRICT_REFS[ref_name], False, True)
        if ref_name in RICH_PLAIN_REFS:
            return (RICH_PLAIN_REFS[ref_name], False, False)
        target = defs.get(ref_name, {})
        return resolve_def_target(ref_name, target, defs)

    for union_key in ("anyOf", "oneOf"):
        if union_key in schema:
            arms = schema[union_key]
            non_null = [
                a for a in arms if not (isinstance(a, dict) and a.get("type") == "null")
            ]
            has_null = len(non_null) < len(arms)
            if len(non_null) == 1:
                inner_ty, _, inner_strict = resolve_scalar_or_ref(non_null[0], defs)
                return (inner_ty, has_null, inner_strict)
            # Check if all non-null arms are string or string const/enum
            if all(
                isinstance(a, dict)
                and (
                    a.get("type") == "string"
                    or (
                        "$ref" in a
                        and resolve_scalar_or_ref(a, defs)[0] == "String"
                    )
                )
                for a in non_null
            ):
                return ("String", has_null, False)
            return ("Value", has_null, False)

    t = schema.get("type")
    has_null = False
    if isinstance(t, list):
        non_null_types = [x for x in t if x != "null"]
        has_null = "null" in t
        t = non_null_types[0] if len(non_null_types) == 1 else None

    if t == "string":
        return ("String", has_null, False)
    if t == "boolean":
        return ("bool", has_null, False)
    if t == "integer":
        fmt = schema.get("format", "")
        minimum = schema.get("minimum")
        if fmt == "uint8":
            return ("u8", has_null, False)
        if fmt == "uint16":
            return ("u16", has_null, False)
        if fmt == "uint32":
            return ("u32", has_null, False)
        if fmt in ("uint64", "uint"):
            return ("u64", has_null, False)
        if fmt == "int32":
            if minimum is not None and minimum >= 0:
                return ("u32", has_null, False)
            return ("i32", has_null, False)
        if minimum is not None and minimum >= 0:
            return ("u64", has_null, False)
        return ("i64", has_null, False)
    if t == "number":
        return ("f64", has_null, False)
    if t == "array":
        items = schema.get("items", True)
        item_ty, _, item_strict = resolve_scalar_or_ref(items, defs)
        return (f"Vec<{item_ty}>", has_null, item_strict)

    return ("Value", True, False)


def resolve_def_target(
    ref_name: str,
    target: Any,
    defs: dict[str, Any],
) -> tuple[str, bool, bool]:
    if not isinstance(target, dict):
        return ("Value", False, False)
    t = target.get("type")
    if t == "string":
        return ("String", False, False)
    if t == "boolean":
        return ("bool", False, False)
    if t == "integer":
        return resolve_scalar_or_ref(target, defs)
    # Check if oneOf/anyOf of string consts/enums -> String!
    for uk in ("oneOf", "anyOf"):
        if uk in target:
            arms = target[uk]
            if all(
                isinstance(a, dict)
                and (
                    a.get("type") == "string"
                    or (
                        "$ref" in a
                        and resolve_scalar_or_ref(a, defs)[0] == "String"
                    )
                )
                for a in arms
            ):
                return ("String", False, False)
    return ("Value", False, False)


def extract_openapi_routes(spec: dict[str, Any]) -> list[tuple[str, str, str]]:
    routes: list[tuple[str, str, str]] = []
    http_methods = {"get", "post", "put", "delete", "patch", "head", "options"}
    for path, ops in sorted(spec.get("paths", {}).items()):
        for method, op in sorted(ops.items()):
            if method.lower() in http_methods:
                op_id = op.get("operationId", "")
                routes.append((method.upper(), path, op_id))
    return routes


def emit_tagged_union(
    lines: list[str],
    enum_name: str,
    struct_suffix: str,
    default_stream_variant: str,
    variants: list[dict[str, Any]],
    defs: dict[str, Any],
    schema_const_name: str,
) -> None:
    variant_specs: list[tuple[str, list[str], list[str]]] = []
    enum_entries: list[tuple[str, str, str, list[tuple[str, str, bool]]]] = []

    for v in variants:
        props = v.get("properties", {})
        wire_type = props["type"]["const"]
        all_props = sorted(props.keys())
        req_props = sorted(v.get("required", []))
        variant_specs.append((wire_type, all_props, req_props))

        pascal = snake_to_pascal(wire_type)
        struct_name = f"{pascal}{struct_suffix}"
        req_set = set(req_props)

        lines.append("#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]")
        lines.append(f"pub struct {struct_name} {{")

        strict_fields: list[tuple[str, str, bool]] = []
        for field_name in sorted(k for k in props.keys() if k != "type"):
            f_schema = props[field_name]
            base_ty, nullable, is_strict = resolve_scalar_or_ref(f_schema, defs)
            is_required = field_name in req_set
            ident, rename = rust_ident(field_name)

            attrs: list[str] = []
            if rename is not None:
                attrs.append(f'rename = {rust_str_lit(rename)}')

            if not is_required or nullable:
                if base_ty == "Value" and is_required:
                    final_ty = "Value"
                    attrs.append("default")
                elif base_ty.startswith("Vec<") and not nullable:
                    final_ty = base_ty
                    attrs.append("default")
                else:
                    final_ty = f"Option<{base_ty}>"
                    attrs.append("default")
                    attrs.append('skip_serializing_if = "Option::is_none"')
            else:
                final_ty = base_ty

            if attrs:
                lines.append(f"    #[serde({', '.join(attrs)})]")
            lines.append(f"    pub {ident}: {final_ty},")
            if is_strict:
                strict_fields.append((ident, field_name, True))

        lines.append(
            '    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]'
        )
        lines.append("    pub unknown_fields: BTreeMap<String, Value>,")
        lines.append("}")
        lines.append("")

        enum_entries.append((wire_type, pascal, struct_name, strict_fields))

    # Schema inventory slice
    lines.append(f"pub const {schema_const_name}: &[VariantSchemaSpec] = &[")
    for wire_type, all_props, req_props in variant_specs:
        props_str = ", ".join(rust_str_lit(p) for p in all_props)
        req_str = ", ".join(rust_str_lit(p) for p in req_props)
        lines.append("    VariantSchemaSpec {")
        lines.append(f"        wire_type: {rust_str_lit(wire_type)},")
        lines.append(f"        properties: &[{props_str}],")
        lines.append(f"        required: &[{req_str}],")
        lines.append("    },")
    lines.append("];")
    lines.append("")

    # Enum definition
    lines.append("#[derive(Debug, Clone, PartialEq)]")
    lines.append(f"pub enum {enum_name} {{")
    for _, pascal, struct_name, _ in enum_entries:
        lines.append(f"    {pascal}({struct_name}),")
    lines.append("    Unknown(UnknownVariant),")
    lines.append("}")
    lines.append("")

    # wire_type helper
    lines.append(f"impl {enum_name} {{")
    lines.append("    pub fn wire_type(&self) -> Option<&str> {")
    lines.append("        match self {")
    for wire_type, pascal, _, _ in enum_entries:
        lines.append(
            f"            Self::{pascal}(_) => Some({rust_str_lit(wire_type)}),"
        )
    lines.append("            Self::Unknown(u) => u.wire_type(),")
    lines.append("        }")
    lines.append("    }")
    lines.append("}")
    lines.append("")

    # WireStrict impl
    lines.append(f"impl WireStrict for {enum_name} {{")
    lines.append(
        "    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {"
    )
    lines.append(
        "        if prefix.is_empty() && collector.primary_wire_type.is_none() {"
    )
    lines.append(
        "            collector.primary_wire_type = self.wire_type().map(ToOwned::to_owned);"
    )
    lines.append("        }")
    lines.append("        match self {")
    for _, pascal, _, strict_fields in enum_entries:
        lines.append(f"            Self::{pascal}(v) => {{")
        lines.append(
            "                collector.record_unknown_fields(prefix, &v.unknown_fields);"
        )
        for ident, field_name, _ in strict_fields:
            lines.append(
                f"                v.{ident}.collect_issues(&join_field_path(prefix, {rust_str_lit(field_name)}), collector);"
            )
        lines.append("            }")
    lines.append(
        "            Self::Unknown(u) => collector.record_unknown_variant(u),"
    )
    lines.append("        }")
    lines.append("    }")
    lines.append("}")
    lines.append("")

    # Serialize impl
    lines.append(f"impl Serialize for {enum_name} {{")
    lines.append(
        "    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>"
    )
    lines.append("    where")
    lines.append("        S: serde::Serializer,")
    lines.append("    {")
    lines.append("        match self {")
    for wire_type, pascal, _, _ in enum_entries:
        lines.append(
            f"            Self::{pascal}(v) => serialize_tagged({rust_str_lit(wire_type)}, v, serializer),"
        )
    lines.append("            Self::Unknown(u) => u.serialize(serializer),")
    lines.append("        }")
    lines.append("    }")
    lines.append("}")
    lines.append("")

    # Deserialize impl
    lines.append(f"impl<'de> Deserialize<'de> for {enum_name} {{")
    lines.append(
        "    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>"
    )
    lines.append("    where")
    lines.append("        D: serde::Deserializer<'de>,")
    lines.append("    {")
    lines.append("        let raw = Value::deserialize(deserializer)?;")
    lines.append('        let tag = raw.get("type").and_then(Value::as_str);')
    lines.append("        match tag {")
    for wire_type, pascal, _, _ in enum_entries:
        lines.append(f"            Some({rust_str_lit(wire_type)}) => {{")
        lines.append("                deserialize_variant_body(raw)")
        lines.append(f"                    .map(Self::{pascal})")
        lines.append("                    .map_err(serde::de::Error::custom)")
        lines.append("            }")
    lines.append("            other => {")
    lines.append(
        '                let emitted_at = raw.get("emitted_at").and_then(Value::as_str).map(ToOwned::to_owned);'
    )
    lines.append(
        f"                Ok(Self::Unknown(UnknownVariant::from_value(WireStreamKind::{default_stream_variant}, other.map(ToOwned::to_owned), emitted_at, raw)))"
    )
    lines.append("            }")
    lines.append("        }")
    lines.append("    }")
    lines.append("}")
    lines.append("")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--schemas-dir",
        type=pathlib.Path,
        required=True,
        help="Directory containing the 8 exported Polytoken JSON schema files",
    )
    parser.add_argument(
        "--out",
        type=pathlib.Path,
        required=True,
        help="Destination Rust source file (crates/pt-wire/src/generated.rs)",
    )
    args = parser.parse_args()

    sdir: pathlib.Path = args.schemas_dir
    openapi = json.loads((sdir / "openapi.json").read_text())
    outpost_openapi = json.loads((sdir / "outpost-openapi.json").read_text())
    sync_schema = json.loads((sdir / "sync-event-schema.json").read_text())
    event_schema = json.loads((sdir / "event-schema.json").read_text())
    fleet_schema = json.loads((sdir / "fleet-event-schema.json").read_text())
    tools_raw = (sdir / "tools.json").read_text().strip()
    slash_raw = (sdir / "slash-commands.json").read_text().strip()
    tui_raw = (sdir / "tui-command-actions.json").read_text().strip()

    # Validate JSON parses cleanly
    json.loads(tools_raw)
    json.loads(slash_raw)
    json.loads(tui_raw)

    daemon_routes = extract_openapi_routes(openapi)
    outpost_routes = extract_openapi_routes(outpost_openapi)

    sse_env = openapi["components"]["schemas"]["SseEnvelope"]
    sse_props = sorted(sse_env["properties"].keys())
    sse_req = sorted(sse_env["required"])

    sync_envelope_props = sorted(sync_schema["properties"].keys())
    sync_envelope_req = sorted(sync_schema["required"])

    lines: list[str] = [
        "// @generated by crates/pt-wire/scripts/gen_inventory.py — DO NOT EDIT BY HAND.",
        "// Source: Polytoken 0.10.3 machine-readable JSON schemas (`polytoken print ...`).",
        "",
        "use std::collections::BTreeMap;",
        "",
        "use serde::{Deserialize, Serialize};",
        "use serde_json::Value;",
        "",
        "use crate::strict::{",
        "    join_field_path, UnknownVariant, WireIssueCollector, WireStreamKind, WireStrict,",
        "};",
        "use crate::types::{",
        "    deserialize_variant_body, serialize_tagged, AskUserQuestionPayload, BlockDeltaPayload,",
        "    ClarificationOption, ContentBlockKind, ContextUsageSnapshot, CurrentGoal,",
        "    ExtensionContext, FleetCatalogV1, FleetProjectV1, FleetSessionV1, GoalProposalContext,",
        "    InterrogativeType, PermissionCandidateRuleContext, PermissionClassifierUnsureReportV1,",
        "    PermissionToolCallContext, PlanHandoffContext, PluginEvent, PluginHealthSnapshot,",
        "    PublicBlockV1, PublicInterrogativePreviewV1, PublicQueuedInputV1, RouteSpec,",
        "    ServiceState, SlashCommandCatalog, SlashCommandMeta, ToolDocsCatalog, ToolMeta,",
        "    TuiActionMeta, VariantSchemaSpec,",
        "};",
        "",
        'pub const TARGET_POLYTOKEN_VERSION: &str = "0.10.3";',
        "",
        "/// Dynamic plugin HTTP surface proxy route mounted outside utoipa OpenAPI paths.",
        'pub const DAEMON_PLUGIN_HTTP_PROXY_PATH: &str = "/plugins/{plugin_name}/http/{*path}";',
        "",
        "pub const SSE_ENVELOPE_SCHEMA: VariantSchemaSpec = VariantSchemaSpec {",
        '    wire_type: "SseEnvelope",',
        f"    properties: &[{', '.join(rust_str_lit(p) for p in sse_props)}],",
        f"    required: &[{', '.join(rust_str_lit(p) for p in sse_req)}],",
        "};",
        "",
        "pub const SYNC_ENVELOPE_SCHEMA: VariantSchemaSpec = VariantSchemaSpec {",
        '    wire_type: "SyncRecordV1",',
        f"    properties: &[{', '.join(rust_str_lit(p) for p in sync_envelope_props)}],",
        f"    required: &[{', '.join(rust_str_lit(p) for p in sync_envelope_req)}],",
        "};",
        "",
        "pub const DAEMON_OPENAPI_ROUTES: &[RouteSpec] = &[",
    ]

    for method, path, op_id in daemon_routes:
        lines.append("    RouteSpec {")
        lines.append(f"        method: {rust_str_lit(method)},")
        lines.append(f"        path: {rust_str_lit(path)},")
        lines.append(f"        operation_id: {rust_str_lit(op_id)},")
        lines.append("    },")
    lines.append("];")
    lines.append("")

    lines.append("pub const OUTPOST_OPENAPI_ROUTES: &[RouteSpec] = &[")
    for method, path, op_id in outpost_routes:
        lines.append("    RouteSpec {")
        lines.append(f"        method: {rust_str_lit(method)},")
        lines.append(f"        path: {rust_str_lit(path)},")
        lines.append(f"        operation_id: {rust_str_lit(op_id)},")
        lines.append("    },")
    lines.append("];")
    lines.append("")

    # Embedded metadata JSON catalogs
    lines.append(f"pub const TOOLS_CATALOG_JSON: &str = {rust_str_lit(tools_raw)};")
    lines.append(
        f"pub const SLASH_COMMANDS_CATALOG_JSON: &str = {rust_str_lit(slash_raw)};"
    )
    lines.append(f"pub const TUI_ACTIONS_CATALOG_JSON: &str = {rust_str_lit(tui_raw)};")
    lines.append("")

    lines.extend(
        [
            "pub fn builtin_tool_docs_catalog() -> ToolDocsCatalog {",
            '    serde_json::from_str(TOOLS_CATALOG_JSON).expect("valid embedded tools.json")',
            "}",
            "",
            "pub fn builtin_tools() -> Vec<ToolMeta> {",
            "    builtin_tool_docs_catalog().tools",
            "}",
            "",
            "pub fn builtin_slash_command_catalog() -> SlashCommandCatalog {",
            '    serde_json::from_str(SLASH_COMMANDS_CATALOG_JSON).expect("valid embedded slash-commands.json")',
            "}",
            "",
            "pub fn builtin_slash_commands() -> Vec<SlashCommandMeta> {",
            "    builtin_slash_command_catalog().commands",
            "}",
            "",
            "pub fn builtin_tui_actions() -> Vec<TuiActionMeta> {",
            '    serde_json::from_str(TUI_ACTIONS_CATALOG_JSON).expect("valid embedded tui-command-actions.json")',
            "}",
            "",
        ]
    )

    # 1. SyncRecordKindV1 (39 variants)
    sync_defs = sync_schema.get("$defs", {})
    sync_variants = sync_defs["SyncRecordKindV1"]["oneOf"]
    emit_tagged_union(
        lines=lines,
        enum_name="SyncRecordKindV1",
        struct_suffix="SyncRecord",
        default_stream_variant="Sync",
        variants=sync_variants,
        defs=sync_defs,
        schema_const_name="SYNC_RECORD_SCHEMAS",
    )

    # 2. DaemonEvent (82 variants)
    event_defs = event_schema.get("$defs", {})
    event_variants = event_schema["oneOf"]
    emit_tagged_union(
        lines=lines,
        enum_name="DaemonEvent",
        struct_suffix="DaemonEvent",
        default_stream_variant="DaemonEvent",
        variants=event_variants,
        defs=event_defs,
        schema_const_name="DAEMON_EVENT_SCHEMAS",
    )

    # 3. FleetEventV1 (9 variants)
    fleet_defs = fleet_schema.get("$defs", {})
    fleet_variants = fleet_schema["oneOf"]
    emit_tagged_union(
        lines=lines,
        enum_name="FleetEventV1",
        struct_suffix="FleetEvent",
        default_stream_variant="HttpResponse",
        variants=fleet_variants,
        defs=fleet_defs,
        schema_const_name="FLEET_EVENT_SCHEMAS",
    )

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text("\n".join(lines) + "\n")
    print(
        f"Generated {args.out}: "
        f"{len(daemon_routes)} daemon routes, "
        f"{len(outpost_routes)} outpost routes, "
        f"{len(sync_variants)} sync record variants, "
        f"{len(event_variants)} daemon event variants, "
        f"{len(fleet_variants)} fleet event variants."
    )


if __name__ == "__main__":
    main()

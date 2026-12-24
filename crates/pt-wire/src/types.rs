use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::generated::{DaemonEvent, SyncRecordKindV1};
use crate::strict::{
    join_field_path, UnknownVariant, WireIssueCollector, WireStreamKind, WireStrict,
};

// ============================================================================
// Inventory & Catalog Metadata Types (tools, slash-commands, tui-actions, routes)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct RouteSpec {
    pub method: &'static str,
    pub path: &'static str,
    pub operation_id: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VariantSchemaSpec {
    pub wire_type: &'static str,
    pub properties: &'static [&'static str],
    pub required: &'static [&'static str],
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogCategoryMeta {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolMeta {
    pub names: Vec<String>,
    pub category: String,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolDocsCatalog {
    pub categories: Vec<CatalogCategoryMeta>,
    pub tools: Vec<ToolMeta>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlashCommandMeta {
    pub canonical: String,
    pub aliases: Vec<String>,
    pub category: String,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlashCommandCatalog {
    pub categories: Vec<CatalogCategoryMeta>,
    pub commands: Vec<SlashCommandMeta>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TuiActionMeta {
    pub id: String,
    pub label: String,
    pub description: String,
    pub scopes: Vec<String>,
    pub default_chords: Vec<String>,
    pub configurable: bool,
}

// ============================================================================
// Envelopes: DaemonEventEnvelope & SyncRecordV1
// ============================================================================

/// SSE frame delivered on `GET /events` (without `?after=`).
/// Top-level carries `seq`, `emitted_at`, `session_id`, and `event` (dispatched on `event.type`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DaemonEventEnvelope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    pub emitted_at: String,
    pub session_id: String,
    pub event: DaemonEvent,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for DaemonEventEnvelope {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        if collector.primary_emitted_at.is_none() {
            collector.primary_emitted_at = Some(self.emitted_at.clone());
        }
        if collector.primary_wire_type.is_none() {
            collector.primary_wire_type = self.event.wire_type().map(ToOwned::to_owned);
        }
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        let event_path = join_field_path(prefix, "event");
        self.event.collect_issues(&event_path, collector);
    }
}

/// Ordered cursor-replayed payload carried inside `SyncEventEnvelope.event` on `GET /events?after=<cursor>`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncRecordV1 {
    pub revision: String,
    pub lineage: String,
    pub emitted_at: String,
    pub record: SyncRecordKindV1,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for SyncRecordV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        if collector.primary_emitted_at.is_none() {
            collector.primary_emitted_at = Some(self.emitted_at.clone());
        }
        if collector.primary_wire_type.is_none() {
            collector.primary_wire_type = self.record.wire_type().map(ToOwned::to_owned);
        }
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        let record_path = join_field_path(prefix, "record");
        self.record.collect_issues(&record_path, collector);
    }
}

/// SSE outer envelope delivered on `GET /events?after=<cursor>`.
/// Top-level carries `seq` (typically `null` on sync stream), `emitted_at`, `session_id`, and `event` (`SyncRecordV1`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncEventEnvelope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    pub emitted_at: String,
    pub session_id: String,
    pub event: SyncRecordV1,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for SyncEventEnvelope {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        if collector.primary_emitted_at.is_none() {
            collector.primary_emitted_at = Some(self.emitted_at.clone());
        }
        if collector.primary_wire_type.is_none() {
            collector.primary_wire_type = self.event.record.wire_type().map(ToOwned::to_owned);
        }
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        let event_path = join_field_path(prefix, "event");
        self.event.collect_issues(&event_path, collector);
    }
}

// ============================================================================
// Public Attachments, Bounded Text/JSON, and PublicBlockV1
// ============================================================================

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicAttachmentV1 {
    pub media_type: String,
    pub byte_length: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_fallback: Option<String>,
    pub availability: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicAttachmentV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicBoundedTextV1 {
    pub text: String,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle: Option<PublicAttachmentV1>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicBoundedTextV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        let handle_path = join_field_path(prefix, "handle");
        self.handle.collect_issues(&handle_path, collector);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicBoundedJsonV1 {
    pub value: Value,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle: Option<PublicAttachmentV1>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicBoundedJsonV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        let handle_path = join_field_path(prefix, "handle");
        self.handle.collect_issues(&handle_path, collector);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicToolResultTextContentV1 {
    pub text: PublicBoundedTextV1,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presentation: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicToolResultImageContentV1 {
    pub attachment: PublicAttachmentV1,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PublicToolResultContentV1 {
    Text(PublicToolResultTextContentV1),
    Image(PublicToolResultImageContentV1),
    Unknown(UnknownVariant),
}

impl WireStrict for PublicToolResultContentV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        match self {
            Self::Text(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.text
                    .collect_issues(&join_field_path(prefix, "text"), collector);
            }
            Self::Image(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.attachment
                    .collect_issues(&join_field_path(prefix, "attachment"), collector);
            }
            Self::Unknown(u) => collector.record_unknown_variant(u),
        }
    }
}

impl Serialize for PublicToolResultContentV1 {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match self {
            Self::Text(v) => serialize_tagged("text", v, serializer),
            Self::Image(v) => serialize_tagged("image", v, serializer),
            Self::Unknown(u) => u.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for PublicToolResultContentV1 {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = Value::deserialize(deserializer)?;
        let tag = raw.get("type").and_then(Value::as_str);
        match tag {
            Some("text") => deserialize_variant_body(raw)
                .map(Self::Text)
                .map_err(serde::de::Error::custom),
            Some("image") => deserialize_variant_body(raw)
                .map(Self::Image)
                .map_err(serde::de::Error::custom),
            other => Ok(Self::Unknown(UnknownVariant::from_value(
                WireStreamKind::History,
                other.map(ToOwned::to_owned),
                None,
                raw,
            ))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicTextBlockV1 {
    pub text: PublicBoundedTextV1,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presentation: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicThinkingBlockV1 {
    pub text: PublicBoundedTextV1,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicToolUseBlockV1 {
    pub id: String,
    pub name: String,
    pub input: PublicBoundedJsonV1,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicToolResultBlockV1 {
    pub tool_use_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    #[serde(default)]
    pub content: Vec<PublicToolResultContentV1>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicImageBlockV1 {
    pub attachment: PublicAttachmentV1,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

/// Public projected content block (`text`, `thinking`, `tool_use`, `tool_result`, `image`),
/// with explicit [`UnknownVariant`] preservation for forward wire strictness.
#[derive(Debug, Clone, PartialEq)]
pub enum PublicBlockV1 {
    Text(PublicTextBlockV1),
    Thinking(PublicThinkingBlockV1),
    ToolUse(PublicToolUseBlockV1),
    ToolResult(PublicToolResultBlockV1),
    Image(PublicImageBlockV1),
    Unknown(UnknownVariant),
}

impl PublicBlockV1 {
    pub fn wire_type(&self) -> Option<&str> {
        match self {
            Self::Text(_) => Some("text"),
            Self::Thinking(_) => Some("thinking"),
            Self::ToolUse(_) => Some("tool_use"),
            Self::ToolResult(_) => Some("tool_result"),
            Self::Image(_) => Some("image"),
            Self::Unknown(u) => u.wire_type(),
        }
    }
}

impl WireStrict for PublicBlockV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        if prefix.is_empty() && collector.primary_wire_type.is_none() {
            collector.primary_wire_type = self.wire_type().map(ToOwned::to_owned);
        }
        match self {
            Self::Text(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.text
                    .collect_issues(&join_field_path(prefix, "text"), collector);
            }
            Self::Thinking(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.text
                    .collect_issues(&join_field_path(prefix, "text"), collector);
            }
            Self::ToolUse(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.input
                    .collect_issues(&join_field_path(prefix, "input"), collector);
            }
            Self::ToolResult(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.content
                    .collect_issues(&join_field_path(prefix, "content"), collector);
            }
            Self::Image(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.attachment
                    .collect_issues(&join_field_path(prefix, "attachment"), collector);
            }
            Self::Unknown(u) => collector.record_unknown_variant(u),
        }
    }
}

impl Serialize for PublicBlockV1 {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match self {
            Self::Text(v) => serialize_tagged("text", v, serializer),
            Self::Thinking(v) => serialize_tagged("thinking", v, serializer),
            Self::ToolUse(v) => serialize_tagged("tool_use", v, serializer),
            Self::ToolResult(v) => serialize_tagged("tool_result", v, serializer),
            Self::Image(v) => serialize_tagged("image", v, serializer),
            Self::Unknown(u) => u.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for PublicBlockV1 {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = Value::deserialize(deserializer)?;
        let tag = raw.get("type").and_then(Value::as_str);
        match tag {
            Some("text") => deserialize_variant_body(raw)
                .map(Self::Text)
                .map_err(serde::de::Error::custom),
            Some("thinking") => deserialize_variant_body(raw)
                .map(Self::Thinking)
                .map_err(serde::de::Error::custom),
            Some("tool_use") => deserialize_variant_body(raw)
                .map(Self::ToolUse)
                .map_err(serde::de::Error::custom),
            Some("tool_result") => deserialize_variant_body(raw)
                .map(Self::ToolResult)
                .map_err(serde::de::Error::custom),
            Some("image") => deserialize_variant_body(raw)
                .map(Self::Image)
                .map_err(serde::de::Error::custom),
            other => Ok(Self::Unknown(UnknownVariant::from_value(
                WireStreamKind::History,
                other.map(ToOwned::to_owned),
                None,
                raw,
            ))),
        }
    }
}

// ============================================================================
// PublicHistoryPageV1, PublicHistoryItemV1, PublicHistoryBodyV1
// ============================================================================

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicAttributionV1 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub facet: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub provenance: String,
    pub secret_coverage: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicAttributionV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicHistoryPageV1 {
    pub checkpoint_id: String,
    pub expires_at: String,
    #[serde(default)]
    pub items: Vec<PublicHistoryItemV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_page: Option<String>,
    pub total_items: u64,
    pub truncated: bool,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicHistoryPageV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.items
            .collect_issues(&join_field_path(prefix, "items"), collector);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicHistoryItemV1 {
    pub raw_index: u64,
    pub lineage: String,
    pub attribution: PublicAttributionV1,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emitted_at: Option<String>,
    pub body: PublicHistoryBodyV1,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicHistoryItemV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        if collector.primary_emitted_at.is_none() {
            collector.primary_emitted_at.clone_from(&self.emitted_at);
        }
        if collector.primary_wire_type.is_none() {
            collector.primary_wire_type = self.body.wire_type().map(ToOwned::to_owned);
        }
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.attribution
            .collect_issues(&join_field_path(prefix, "attribution"), collector);
        self.body
            .collect_issues(&join_field_path(prefix, "body"), collector);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicUserMessageBodyV1 {
    pub content: PublicBoundedTextV1,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<PublicAttachmentV1>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicAssistantMessageBodyV1 {
    #[serde(default)]
    pub blocks: Vec<PublicBlockV1>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicToolResultBodyV1 {
    #[serde(default)]
    pub results: Vec<PublicBlockV1>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicFacetSwitchBodyV1 {
    pub from: String,
    pub to: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicModelSwitchBodyV1 {
    pub from_model: String,
    pub to_model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_effort: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicMcpServerSwitchBodyV1 {
    pub server_name: String,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_seq: Option<u64>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicModelOptionsChangedBodyV1 {
    pub action: Value,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicContextClearedBodyV1 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub facet: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_path: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicCompactionBodyV1 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction_id: Option<String>,
    pub summary: PublicBoundedTextV1,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicSystemReminderBodyV1 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    pub reason: String,
    pub display_name: String,
    pub body: PublicBoundedTextV1,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicNotificationBatchBodyV1 {
    pub display: Value,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicSubagentSpawnBodyV1 {
    pub handle: String,
    pub subagent_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicSubagentCompleteBodyV1 {
    pub handle: String,
    pub outcome: String,
    pub result_summary: PublicBoundedTextV1,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicSessionLifecycleBodyV1 {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicPluginCardBodyV1 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub plugin: String,
    pub markdown: PublicBoundedTextV1,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicClassifierDecisionBodyV1 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub risk_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permissiveness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explanation: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicImageReferenceBodyV1 {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment: Option<PublicAttachmentV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_size_bytes: Option<u64>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicLocalCommandBodyV1 {
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub stdout: PublicBoundedTextV1,
    pub stderr: PublicBoundedTextV1,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicTurnOutcomeBodyV1 {
    pub prompt_id: String,
    pub outcome: String,
    pub ended_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

/// Typed body of [`PublicHistoryItemV1`]. Unknown future variants decode into [`Self::Unknown`]
/// carrying an [`UnknownWireDiagnostic`](crate::strict::UnknownWireDiagnostic).
#[derive(Debug, Clone, PartialEq)]
pub enum PublicHistoryBodyV1 {
    UserMessage(PublicUserMessageBodyV1),
    AssistantMessage(PublicAssistantMessageBodyV1),
    ToolResult(PublicToolResultBodyV1),
    FacetSwitch(PublicFacetSwitchBodyV1),
    ModelSwitch(PublicModelSwitchBodyV1),
    McpServerSwitch(PublicMcpServerSwitchBodyV1),
    ModelOptionsChanged(PublicModelOptionsChangedBodyV1),
    ContextCleared(PublicContextClearedBodyV1),
    Compaction(PublicCompactionBodyV1),
    SystemReminder(PublicSystemReminderBodyV1),
    NotificationBatch(PublicNotificationBatchBodyV1),
    SubagentSpawn(PublicSubagentSpawnBodyV1),
    SubagentComplete(PublicSubagentCompleteBodyV1),
    SessionLifecycle(PublicSessionLifecycleBodyV1),
    PluginCard(PublicPluginCardBodyV1),
    ClassifierDecision(PublicClassifierDecisionBodyV1),
    ImageReference(PublicImageReferenceBodyV1),
    LocalCommand(PublicLocalCommandBodyV1),
    TurnOutcomeV1(PublicTurnOutcomeBodyV1),
    Unknown(UnknownVariant),
}

impl PublicHistoryBodyV1 {
    pub fn wire_type(&self) -> Option<&str> {
        match self {
            Self::UserMessage(_) => Some("user_message"),
            Self::AssistantMessage(_) => Some("assistant_message"),
            Self::ToolResult(_) => Some("tool_result"),
            Self::FacetSwitch(_) => Some("facet_switch"),
            Self::ModelSwitch(_) => Some("model_switch"),
            Self::McpServerSwitch(_) => Some("mcp_server_switch"),
            Self::ModelOptionsChanged(_) => Some("model_options_changed"),
            Self::ContextCleared(_) => Some("context_cleared"),
            Self::Compaction(_) => Some("compaction"),
            Self::SystemReminder(_) => Some("system_reminder"),
            Self::NotificationBatch(_) => Some("notification_batch"),
            Self::SubagentSpawn(_) => Some("subagent_spawn"),
            Self::SubagentComplete(_) => Some("subagent_complete"),
            Self::SessionLifecycle(_) => Some("session_lifecycle"),
            Self::PluginCard(_) => Some("plugin_card"),
            Self::ClassifierDecision(_) => Some("classifier_decision"),
            Self::ImageReference(_) => Some("image_reference"),
            Self::LocalCommand(_) => Some("local_command"),
            Self::TurnOutcomeV1(_) => Some("turn_outcome_v1"),
            Self::Unknown(u) => u.wire_type(),
        }
    }
}

impl WireStrict for PublicHistoryBodyV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        match self {
            Self::UserMessage(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.content
                    .collect_issues(&join_field_path(prefix, "content"), collector);
                v.attachments
                    .collect_issues(&join_field_path(prefix, "attachments"), collector);
            }
            Self::AssistantMessage(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.blocks
                    .collect_issues(&join_field_path(prefix, "blocks"), collector);
            }
            Self::ToolResult(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.results
                    .collect_issues(&join_field_path(prefix, "results"), collector);
            }
            Self::FacetSwitch(v) => collector.record_unknown_fields(prefix, &v.unknown_fields),
            Self::ModelSwitch(v) => collector.record_unknown_fields(prefix, &v.unknown_fields),
            Self::McpServerSwitch(v) => collector.record_unknown_fields(prefix, &v.unknown_fields),
            Self::ModelOptionsChanged(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields)
            }
            Self::ContextCleared(v) => collector.record_unknown_fields(prefix, &v.unknown_fields),
            Self::Compaction(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.summary
                    .collect_issues(&join_field_path(prefix, "summary"), collector);
            }
            Self::SystemReminder(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.body
                    .collect_issues(&join_field_path(prefix, "body"), collector);
            }
            Self::NotificationBatch(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields)
            }
            Self::SubagentSpawn(v) => collector.record_unknown_fields(prefix, &v.unknown_fields),
            Self::SubagentComplete(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.result_summary
                    .collect_issues(&join_field_path(prefix, "result_summary"), collector);
            }
            Self::SessionLifecycle(v) => collector.record_unknown_fields(prefix, &v.unknown_fields),
            Self::PluginCard(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.markdown
                    .collect_issues(&join_field_path(prefix, "markdown"), collector);
            }
            Self::ClassifierDecision(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields)
            }
            Self::ImageReference(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.attachment
                    .collect_issues(&join_field_path(prefix, "attachment"), collector);
            }
            Self::LocalCommand(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
                v.stdout
                    .collect_issues(&join_field_path(prefix, "stdout"), collector);
                v.stderr
                    .collect_issues(&join_field_path(prefix, "stderr"), collector);
            }
            Self::TurnOutcomeV1(v) => collector.record_unknown_fields(prefix, &v.unknown_fields),
            Self::Unknown(u) => collector.record_unknown_variant(u),
        }
    }
}

impl Serialize for PublicHistoryBodyV1 {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match self {
            Self::UserMessage(v) => serialize_tagged("user_message", v, serializer),
            Self::AssistantMessage(v) => serialize_tagged("assistant_message", v, serializer),
            Self::ToolResult(v) => serialize_tagged("tool_result", v, serializer),
            Self::FacetSwitch(v) => serialize_tagged("facet_switch", v, serializer),
            Self::ModelSwitch(v) => serialize_tagged("model_switch", v, serializer),
            Self::McpServerSwitch(v) => serialize_tagged("mcp_server_switch", v, serializer),
            Self::ModelOptionsChanged(v) => {
                serialize_tagged("model_options_changed", v, serializer)
            }
            Self::ContextCleared(v) => serialize_tagged("context_cleared", v, serializer),
            Self::Compaction(v) => serialize_tagged("compaction", v, serializer),
            Self::SystemReminder(v) => serialize_tagged("system_reminder", v, serializer),
            Self::NotificationBatch(v) => serialize_tagged("notification_batch", v, serializer),
            Self::SubagentSpawn(v) => serialize_tagged("subagent_spawn", v, serializer),
            Self::SubagentComplete(v) => serialize_tagged("subagent_complete", v, serializer),
            Self::SessionLifecycle(v) => serialize_tagged("session_lifecycle", v, serializer),
            Self::PluginCard(v) => serialize_tagged("plugin_card", v, serializer),
            Self::ClassifierDecision(v) => serialize_tagged("classifier_decision", v, serializer),
            Self::ImageReference(v) => serialize_tagged("image_reference", v, serializer),
            Self::LocalCommand(v) => serialize_tagged("local_command", v, serializer),
            Self::TurnOutcomeV1(v) => serialize_tagged("turn_outcome_v1", v, serializer),
            Self::Unknown(u) => u.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for PublicHistoryBodyV1 {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = Value::deserialize(deserializer)?;
        let tag = raw.get("type").and_then(Value::as_str);
        match tag {
            Some("user_message") => deserialize_variant_body(raw)
                .map(Self::UserMessage)
                .map_err(serde::de::Error::custom),
            Some("assistant_message") => deserialize_variant_body(raw)
                .map(Self::AssistantMessage)
                .map_err(serde::de::Error::custom),
            Some("tool_result") => deserialize_variant_body(raw)
                .map(Self::ToolResult)
                .map_err(serde::de::Error::custom),
            Some("facet_switch") => deserialize_variant_body(raw)
                .map(Self::FacetSwitch)
                .map_err(serde::de::Error::custom),
            Some("model_switch") => deserialize_variant_body(raw)
                .map(Self::ModelSwitch)
                .map_err(serde::de::Error::custom),
            Some("mcp_server_switch") => deserialize_variant_body(raw)
                .map(Self::McpServerSwitch)
                .map_err(serde::de::Error::custom),
            Some("model_options_changed") => deserialize_variant_body(raw)
                .map(Self::ModelOptionsChanged)
                .map_err(serde::de::Error::custom),
            Some("context_cleared") => deserialize_variant_body(raw)
                .map(Self::ContextCleared)
                .map_err(serde::de::Error::custom),
            Some("compaction") => deserialize_variant_body(raw)
                .map(Self::Compaction)
                .map_err(serde::de::Error::custom),
            Some("system_reminder") => deserialize_variant_body(raw)
                .map(Self::SystemReminder)
                .map_err(serde::de::Error::custom),
            Some("notification_batch") => deserialize_variant_body(raw)
                .map(Self::NotificationBatch)
                .map_err(serde::de::Error::custom),
            Some("subagent_spawn") => deserialize_variant_body(raw)
                .map(Self::SubagentSpawn)
                .map_err(serde::de::Error::custom),
            Some("subagent_complete") => deserialize_variant_body(raw)
                .map(Self::SubagentComplete)
                .map_err(serde::de::Error::custom),
            Some("session_lifecycle") => deserialize_variant_body(raw)
                .map(Self::SessionLifecycle)
                .map_err(serde::de::Error::custom),
            Some("plugin_card") => deserialize_variant_body(raw)
                .map(Self::PluginCard)
                .map_err(serde::de::Error::custom),
            Some("classifier_decision") => deserialize_variant_body(raw)
                .map(Self::ClassifierDecision)
                .map_err(serde::de::Error::custom),
            Some("image_reference") => deserialize_variant_body(raw)
                .map(Self::ImageReference)
                .map_err(serde::de::Error::custom),
            Some("local_command") => deserialize_variant_body(raw)
                .map(Self::LocalCommand)
                .map_err(serde::de::Error::custom),
            Some("turn_outcome_v1") => deserialize_variant_body(raw)
                .map(Self::TurnOutcomeV1)
                .map_err(serde::de::Error::custom),
            other => Ok(Self::Unknown(UnknownVariant::from_value(
                WireStreamKind::History,
                other.map(ToOwned::to_owned),
                None,
                raw,
            ))),
        }
    }
}

// ============================================================================
// Interrogatives & Streaming Block Types
// ============================================================================

/// Known `interrogative_type` tags on `DaemonEvent::Interrogative` (plus `ask_user_question`
/// when used in `PublicInterrogativePreviewV1`), with explicit [`UnknownVariant`] preservation.
#[derive(Debug, Clone, PartialEq)]
pub enum InterrogativeType {
    Permission,
    Confirmation,
    Clarification,
    Capability,
    PlanHandoff,
    GoalProposal,
    AskUserQuestion,
    Unknown(UnknownVariant),
}

impl InterrogativeType {
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::Permission => Some("permission"),
            Self::Confirmation => Some("confirmation"),
            Self::Clarification => Some("clarification"),
            Self::Capability => Some("capability"),
            Self::PlanHandoff => Some("plan_handoff"),
            Self::GoalProposal => Some("goal_proposal"),
            Self::AskUserQuestion => Some("ask_user_question"),
            Self::Unknown(u) => u.wire_type(),
        }
    }
}

impl WireStrict for InterrogativeType {
    fn collect_issues(&self, _prefix: &str, collector: &mut WireIssueCollector) {
        if let Self::Unknown(u) = self {
            collector.record_unknown_variant(u);
        }
    }
}

impl Serialize for InterrogativeType {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match self {
            Self::Permission => serializer.serialize_str("permission"),
            Self::Confirmation => serializer.serialize_str("confirmation"),
            Self::Clarification => serializer.serialize_str("clarification"),
            Self::Capability => serializer.serialize_str("capability"),
            Self::PlanHandoff => serializer.serialize_str("plan_handoff"),
            Self::GoalProposal => serializer.serialize_str("goal_proposal"),
            Self::AskUserQuestion => serializer.serialize_str("ask_user_question"),
            Self::Unknown(u) => u.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for InterrogativeType {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = Value::deserialize(deserializer)?;
        match raw.as_str() {
            Some("permission") => Ok(Self::Permission),
            Some("confirmation") => Ok(Self::Confirmation),
            Some("clarification") => Ok(Self::Clarification),
            Some("capability") => Ok(Self::Capability),
            Some("plan_handoff") => Ok(Self::PlanHandoff),
            Some("goal_proposal") => Ok(Self::GoalProposal),
            Some("ask_user_question") => Ok(Self::AskUserQuestion),
            other => {
                let wire_type = other
                    .map(ToOwned::to_owned)
                    .or_else(|| raw.get("type").and_then(Value::as_str).map(ToOwned::to_owned));
                Ok(Self::Unknown(UnknownVariant::from_value(
                    WireStreamKind::DaemonEvent,
                    wire_type,
                    None,
                    raw,
                )))
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AskUserQuestionMode {
    SingleSelect,
    MultiSelect,
    Text,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AskUserQuestionOption {
    pub id: String,
    pub label: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub justification: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for AskUserQuestionOption {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AskUserQuestion {
    pub id: String,
    pub question: String,
    pub mode: AskUserQuestionMode,
    #[serde(default)]
    pub allow_free_text: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(default)]
    pub options: Vec<AskUserQuestionOption>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for AskUserQuestion {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.options
            .collect_issues(&join_field_path(prefix, "options"), collector);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AskUserQuestionPayload {
    pub questions: Vec<AskUserQuestion>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for AskUserQuestionPayload {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.questions
            .collect_issues(&join_field_path(prefix, "questions"), collector);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AskUserQuestionReply {
    pub question_id: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub selected_option_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub free_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ClarificationOption {
    pub key: String,
    pub label: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for ClarificationOption {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExtensionContext {
    pub extension_name: String,
    pub capabilities: Vec<String>,
    pub manifest_summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_package_digest: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for ExtensionContext {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlanHandoffActionLabels {
    pub implement_new_context: String,
    pub implement_current_context: String,
    pub cancel: String,
    #[serde(default)]
    pub refuse: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PlanHandoffActionLabels {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlanHandoffContext {
    pub plan_path: String,
    pub display_path: String,
    pub plan_text: String,
    pub target_facet: String,
    pub title: String,
    pub action_labels: PlanHandoffActionLabels,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PlanHandoffContext {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.action_labels
            .collect_issues(&join_field_path(prefix, "action_labels"), collector);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanHandoffDecision {
    ImplementNewContext,
    ImplementCurrentContext,
    Cancel,
    Refuse { feedback: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GoalProposalActionLabels {
    pub accept: String,
    pub reject: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for GoalProposalActionLabels {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GoalProposalContext {
    pub proposed_summary: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proposed_file_path: Option<String>,
    pub action_labels: GoalProposalActionLabels,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for GoalProposalContext {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.action_labels
            .collect_issues(&join_field_path(prefix, "action_labels"), collector);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PermissionToolCallContext {
    pub tool_use_id: String,
    pub tool_name: String,
    #[serde(default)]
    pub input: Value,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PermissionToolCallContext {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PermissionCandidateRuleContext {
    pub candidate_rule_raw: String,
    pub candidate_rule_resolved_today: String,
    pub keep_targets: Vec<String>,
    pub default_target: String,
    pub floor_context: Value,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PermissionCandidateRuleContext {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PermissionClassifierUnsureReportV1 {
    pub risk_level: String,
    pub user_permissiveness_level: String,
    pub explanation: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PermissionClassifierUnsureReportV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

/// Body of `POST /interrogative/{id}/respond`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum InterrogativeResponse {
    Cancel,
    PermissionAnswer {
        granted: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        persistence_target: Option<String>,
    },
    ConfirmationAnswer {
        confirmed: bool,
    },
    ClarificationChoice {
        choice: String,
    },
    ClarificationText {
        text: String,
    },
    CapabilityAnswer {
        granted: bool,
    },
    PlanHandoffAnswer {
        decision: PlanHandoffDecision,
    },
    GoalProposalAnswer {
        accepted: bool,
    },
    AskUserQuestionAnswers {
        answers: Vec<AskUserQuestionReply>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InterrogativeResponseRequest {
    #[serde(flatten)]
    pub response: InterrogativeResponse,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_context: Option<ClientOperationContextV1>,
}

// ============================================================================
// ContentBlockKind, BlockDeltaPayload, ServiceState, PluginEvent, PluginHealthSnapshot
// ============================================================================

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolUseBlockKind {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_metadata: Option<Value>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct UnitBlockKind {
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ContentBlockKind {
    Text(UnitBlockKind),
    ToolUse(ToolUseBlockKind),
    Thinking(UnitBlockKind),
    RedactedThinking(UnitBlockKind),
    OpenAiReasoningOpaque(UnitBlockKind),
    CopilotReasoningV1(UnitBlockKind),
    Unknown(UnknownVariant),
}

impl WireStrict for ContentBlockKind {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        match self {
            Self::Text(v)
            | Self::Thinking(v)
            | Self::RedactedThinking(v)
            | Self::OpenAiReasoningOpaque(v)
            | Self::CopilotReasoningV1(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
            }
            Self::ToolUse(v) => collector.record_unknown_fields(prefix, &v.unknown_fields),
            Self::Unknown(u) => collector.record_unknown_variant(u),
        }
    }
}

impl Serialize for ContentBlockKind {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match self {
            Self::Text(v) => serialize_tagged("text", v, serializer),
            Self::ToolUse(v) => serialize_tagged("tool_use", v, serializer),
            Self::Thinking(v) => serialize_tagged("thinking", v, serializer),
            Self::RedactedThinking(v) => serialize_tagged("redacted_thinking", v, serializer),
            Self::OpenAiReasoningOpaque(v) => {
                serialize_tagged("open_ai_reasoning_opaque", v, serializer)
            }
            Self::CopilotReasoningV1(v) => serialize_tagged("copilot_reasoning_v1", v, serializer),
            Self::Unknown(u) => u.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for ContentBlockKind {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = Value::deserialize(deserializer)?;
        let tag = raw.get("type").and_then(Value::as_str);
        match tag {
            Some("text") => deserialize_variant_body(raw)
                .map(Self::Text)
                .map_err(serde::de::Error::custom),
            Some("tool_use") => deserialize_variant_body(raw)
                .map(Self::ToolUse)
                .map_err(serde::de::Error::custom),
            Some("thinking") => deserialize_variant_body(raw)
                .map(Self::Thinking)
                .map_err(serde::de::Error::custom),
            Some("redacted_thinking") => deserialize_variant_body(raw)
                .map(Self::RedactedThinking)
                .map_err(serde::de::Error::custom),
            Some("open_ai_reasoning_opaque") => deserialize_variant_body(raw)
                .map(Self::OpenAiReasoningOpaque)
                .map_err(serde::de::Error::custom),
            Some("copilot_reasoning_v1") => deserialize_variant_body(raw)
                .map(Self::CopilotReasoningV1)
                .map_err(serde::de::Error::custom),
            other => Ok(Self::Unknown(UnknownVariant::from_value(
                WireStreamKind::DaemonEvent,
                other.map(ToOwned::to_owned),
                None,
                raw,
            ))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TextDeltaPayload {
    pub text: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolUseInputDeltaPayload {
    pub partial_json: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SignatureDeltaPayload {
    pub signature: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RedactedThinkingDeltaPayload {
    pub data: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OpenAiReasoningOpaqueDeltaPayload {
    pub id: String,
    pub data: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CopilotReasoningEvidenceDeltaPayload {
    pub payload: Value,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum BlockDeltaPayload {
    Text(TextDeltaPayload),
    ToolUseInput(ToolUseInputDeltaPayload),
    Thinking(TextDeltaPayload),
    SignatureDelta(SignatureDeltaPayload),
    RedactedThinking(RedactedThinkingDeltaPayload),
    OpenAiReasoningOpaque(OpenAiReasoningOpaqueDeltaPayload),
    OpenAiReasoningSummary(TextDeltaPayload),
    CopilotReasoningEvidenceV1(CopilotReasoningEvidenceDeltaPayload),
    CopilotReasoningTextV1(TextDeltaPayload),
    Unknown(UnknownVariant),
}

impl WireStrict for BlockDeltaPayload {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        match self {
            Self::Text(v)
            | Self::Thinking(v)
            | Self::OpenAiReasoningSummary(v)
            | Self::CopilotReasoningTextV1(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields);
            }
            Self::ToolUseInput(v) => collector.record_unknown_fields(prefix, &v.unknown_fields),
            Self::SignatureDelta(v) => collector.record_unknown_fields(prefix, &v.unknown_fields),
            Self::RedactedThinking(v) => collector.record_unknown_fields(prefix, &v.unknown_fields),
            Self::OpenAiReasoningOpaque(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields)
            }
            Self::CopilotReasoningEvidenceV1(v) => {
                collector.record_unknown_fields(prefix, &v.unknown_fields)
            }
            Self::Unknown(u) => collector.record_unknown_variant(u),
        }
    }
}

impl Serialize for BlockDeltaPayload {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match self {
            Self::Text(v) => serialize_tagged("text", v, serializer),
            Self::ToolUseInput(v) => serialize_tagged("tool_use_input", v, serializer),
            Self::Thinking(v) => serialize_tagged("thinking", v, serializer),
            Self::SignatureDelta(v) => serialize_tagged("signature_delta", v, serializer),
            Self::RedactedThinking(v) => serialize_tagged("redacted_thinking", v, serializer),
            Self::OpenAiReasoningOpaque(v) => {
                serialize_tagged("open_ai_reasoning_opaque", v, serializer)
            }
            Self::OpenAiReasoningSummary(v) => {
                serialize_tagged("open_ai_reasoning_summary", v, serializer)
            }
            Self::CopilotReasoningEvidenceV1(v) => {
                serialize_tagged("copilot_reasoning_evidence_v1", v, serializer)
            }
            Self::CopilotReasoningTextV1(v) => {
                serialize_tagged("copilot_reasoning_text_v1", v, serializer)
            }
            Self::Unknown(u) => u.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for BlockDeltaPayload {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = Value::deserialize(deserializer)?;
        let tag = raw.get("type").and_then(Value::as_str);
        match tag {
            Some("text") => deserialize_variant_body(raw)
                .map(Self::Text)
                .map_err(serde::de::Error::custom),
            Some("tool_use_input") => deserialize_variant_body(raw)
                .map(Self::ToolUseInput)
                .map_err(serde::de::Error::custom),
            Some("thinking") => deserialize_variant_body(raw)
                .map(Self::Thinking)
                .map_err(serde::de::Error::custom),
            Some("signature_delta") => deserialize_variant_body(raw)
                .map(Self::SignatureDelta)
                .map_err(serde::de::Error::custom),
            Some("redacted_thinking") => deserialize_variant_body(raw)
                .map(Self::RedactedThinking)
                .map_err(serde::de::Error::custom),
            Some("open_ai_reasoning_opaque") => deserialize_variant_body(raw)
                .map(Self::OpenAiReasoningOpaque)
                .map_err(serde::de::Error::custom),
            Some("open_ai_reasoning_summary") => deserialize_variant_body(raw)
                .map(Self::OpenAiReasoningSummary)
                .map_err(serde::de::Error::custom),
            Some("copilot_reasoning_evidence_v1") => deserialize_variant_body(raw)
                .map(Self::CopilotReasoningEvidenceV1)
                .map_err(serde::de::Error::custom),
            Some("copilot_reasoning_text_v1") => deserialize_variant_body(raw)
                .map(Self::CopilotReasoningTextV1)
                .map_err(serde::de::Error::custom),
            other => Ok(Self::Unknown(UnknownVariant::from_value(
                WireStreamKind::DaemonEvent,
                other.map(ToOwned::to_owned),
                None,
                raw,
            ))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SurfaceSourceV1 {
    PluginHttp { path: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PluginEvent {
    #[serde(rename = "type")]
    pub event_type: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<SurfaceSourceV1>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PluginEvent {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServiceState {
    Running,
    Restarting { attempt: u8, max: u8 },
    Stopped,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PluginHealthSnapshot {
    pub plugin_name: String,
    pub state: String,
    pub queue_depth: u64,
    pub dropped_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_call_duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PluginHealthSnapshot {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

// ============================================================================
// SessionSyncSnapshotV1, SyncSummaryV1, SessionStateSnapshot, DaemonCatalogV1
// ============================================================================

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextUsageSnapshot {
    pub used_tokens: u32,
    pub limit_tokens: u32,
    #[serde(default = "default_usage_source")]
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_limit_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fixed_overhead_tokens: Option<u32>,
    #[serde(default)]
    pub usage_includes_fixed_overhead: bool,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

fn default_usage_source() -> String {
    "provider".to_string()
}

impl WireStrict for ContextUsageSnapshot {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicQueuedInputV1 {
    pub queue_item_id: String,
    pub content_preview: String,
    pub image_count: u32,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicQueuedInputV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicInterrogativePreviewV1 {
    pub kind: InterrogativeType,
    pub display: String,
    #[serde(default)]
    pub allowed_responses: Vec<String>,
    #[serde(default)]
    pub persistence_choices: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extension_context: Option<ExtensionContext>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicInterrogativePreviewV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.kind
            .collect_issues(&join_field_path(prefix, "kind"), collector);
        self.extension_context
            .collect_issues(&join_field_path(prefix, "extension_context"), collector);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicInterrogativeV1 {
    pub interrogative_id: String,
    pub preview: PublicInterrogativePreviewV1,
    pub emitted_at: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicInterrogativeV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.preview
            .collect_issues(&join_field_path(prefix, "preview"), collector);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicActionAvailabilityV1 {
    pub can_submit_prompt: bool,
    pub can_cancel_turn: bool,
    pub can_queue_input: bool,
    pub can_dequeue_newest: bool,
    pub can_switch_selection: bool,
    pub can_compact: bool,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicActionAvailabilityV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct PublicContextStateV1 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_compaction_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<ContextUsageSnapshot>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicContextStateV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.usage
            .collect_issues(&join_field_path(prefix, "usage"), collector);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicHistoryHandleV1 {
    pub checkpoint_id: String,
    pub expires_at: String,
    pub total_items: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_page: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicHistoryHandleV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicJobSummaryV1 {
    pub handle: String,
    pub kind: String,
    pub status: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicJobSummaryV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicOperationWindowV1 {
    pub window_id: String,
    pub token: String,
    pub expires_at: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicOperationWindowV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicQueueSnapshotV1 {
    pub revision: String,
    #[serde(default)]
    pub items: Vec<PublicQueuedInputV1>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicQueueSnapshotV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.items
            .collect_issues(&join_field_path(prefix, "items"), collector);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicSelectionsV1 {
    pub facet: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_options: Option<Value>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicSelectionsV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublicTurnStateV1 {
    pub generation: u64,
    pub phase: String,
    pub cancel_requested: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry: Option<Value>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PublicTurnStateV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SurfaceSnapshotV1 {
    pub plugin_name: String,
    pub surface_id: String,
    pub generation: String,
    pub revision: String,
    pub source: SurfaceSourceV1,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for SurfaceSnapshotV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TodoSnapshot {
    pub id: u64,
    pub title: String,
    pub description: String,
    pub status: String,
    #[serde(default)]
    pub dependencies: Vec<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emitted_at: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for TodoSnapshot {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CurrentGoal {
    pub id: String,
    pub lifecycle: String,
    pub summary: String,
    pub file: Value,
    pub created_at: String,
    pub updated_at: String,
    pub activated_at: String,
    pub source: String,
    pub continuation_count: u32,
    #[serde(default)]
    pub agent_resume_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_reiterated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_reason: Option<Value>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for CurrentGoal {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct GoalStatusResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_goal: Option<CurrentGoal>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for GoalStatusResponse {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.current_goal
            .collect_issues(&join_field_path(prefix, "current_goal"), collector);
    }
}

/// Complete `GET /sync` snapshot body.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionSyncSnapshotV1 {
    pub version: i32,
    pub daemon_epoch: String,
    pub cursor: String,
    pub catalog_revision: String,
    #[serde(default)]
    pub features: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_applied: Option<bool>,
    pub actions: PublicActionAvailabilityV1,
    pub queue: PublicQueueSnapshotV1,
    pub selections: PublicSelectionsV1,
    pub context: PublicContextStateV1,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<PublicTurnStateV1>,
    #[serde(default)]
    pub active_blocks: Vec<PublicBlockV1>,
    #[serde(default)]
    pub interrogatives: Vec<PublicInterrogativeV1>,
    #[serde(default)]
    pub jobs: Vec<PublicJobSummaryV1>,
    #[serde(default)]
    pub todos: Vec<TodoSnapshot>,
    #[serde(default)]
    pub surfaces: Vec<SurfaceSnapshotV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<GoalStatusResponse>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_window: Option<PublicOperationWindowV1>,
    pub notification_count: u64,
    pub history: PublicHistoryHandleV1,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for SessionSyncSnapshotV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.actions
            .collect_issues(&join_field_path(prefix, "actions"), collector);
        self.queue
            .collect_issues(&join_field_path(prefix, "queue"), collector);
        self.selections
            .collect_issues(&join_field_path(prefix, "selections"), collector);
        self.context
            .collect_issues(&join_field_path(prefix, "context"), collector);
        self.turn
            .collect_issues(&join_field_path(prefix, "turn"), collector);
        self.active_blocks
            .collect_issues(&join_field_path(prefix, "active_blocks"), collector);
        self.interrogatives
            .collect_issues(&join_field_path(prefix, "interrogatives"), collector);
        self.jobs
            .collect_issues(&join_field_path(prefix, "jobs"), collector);
        self.todos
            .collect_issues(&join_field_path(prefix, "todos"), collector);
        self.surfaces
            .collect_issues(&join_field_path(prefix, "surfaces"), collector);
        self.goal
            .collect_issues(&join_field_path(prefix, "goal"), collector);
        self.operation_window
            .collect_issues(&join_field_path(prefix, "operation_window"), collector);
        self.history
            .collect_issues(&join_field_path(prefix, "history"), collector);
    }
}

/// Compact `GET /sync/summary` projection.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncSummaryV1 {
    pub version: i32,
    pub daemon_epoch: String,
    pub cursor: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub busy: bool,
    pub attention: bool,
    pub history_checkpoint: String,
    pub history_total_items: u64,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for SyncSummaryV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FlagEntry {
    pub path: String,
    pub mode: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for FlagEntry {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConversationUpdateV1 {
    pub text: String,
    pub emitted_at: String,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for ConversationUpdateV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SourceControlSnapshot {
    pub kind: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dirty: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ahead: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub behind: Option<i32>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for SourceControlSnapshot {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct McpServerStatusEntry {
    pub server_name: String,
    pub status: Value,
    pub tool_count: u32,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for McpServerStatusEntry {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GoalDriverLimitsSnapshot {
    pub max_continuations_per_goal: u32,
    pub max_agent_resumes_per_goal: u32,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for GoalDriverLimitsSnapshot {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompactionObservationIdleV1 {
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_manual: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompactionObservationActiveV1 {
    pub compaction_id: String,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_manual: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct CompactionObservationUnknownV1 {
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

/// Authoritative compaction ownership sampled for `GET /state` consumers.
#[derive(Debug, Clone, PartialEq)]
pub enum CompactionObservationV1 {
    Idle(CompactionObservationIdleV1),
    Active(CompactionObservationActiveV1),
    UnknownState(CompactionObservationUnknownV1),
    Unknown(UnknownVariant),
}

impl CompactionObservationV1 {
    pub fn wire_type(&self) -> Option<&str> {
        match self {
            Self::Idle(_) => Some("idle"),
            Self::Active(_) => Some("active"),
            Self::UnknownState(_) => Some("unknown"),
            Self::Unknown(u) => u.wire_type(),
        }
    }
}

impl WireStrict for CompactionObservationV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        if prefix.is_empty() && collector.primary_wire_type.is_none() {
            collector.primary_wire_type = self.wire_type().map(ToOwned::to_owned);
        }
        match self {
            Self::Idle(v) => collector.record_unknown_fields(prefix, &v.unknown_fields),
            Self::Active(v) => collector.record_unknown_fields(prefix, &v.unknown_fields),
            Self::UnknownState(v) => collector.record_unknown_fields(prefix, &v.unknown_fields),
            Self::Unknown(u) => collector.record_unknown_variant(u),
        }
    }
}

impl Serialize for CompactionObservationV1 {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match self {
            Self::Idle(v) => serialize_tagged("idle", v, serializer),
            Self::Active(v) => serialize_tagged("active", v, serializer),
            Self::UnknownState(v) => serialize_tagged("unknown", v, serializer),
            Self::Unknown(u) => u.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for CompactionObservationV1 {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = Value::deserialize(deserializer)?;
        let tag = raw.get("type").and_then(Value::as_str);
        match tag {
            Some("idle") => deserialize_variant_body(raw)
                .map(Self::Idle)
                .map_err(serde::de::Error::custom),
            Some("active") => deserialize_variant_body(raw)
                .map(Self::Active)
                .map_err(serde::de::Error::custom),
            Some("unknown") => deserialize_variant_body(raw)
                .map(Self::UnknownState)
                .map_err(serde::de::Error::custom),
            other => Ok(Self::Unknown(UnknownVariant::from_value(
                WireStreamKind::HttpResponse,
                other.map(ToOwned::to_owned),
                None,
                raw,
            ))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AcquisitionIdV1 {
    pub instance: u64,
    pub attempt: u64,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for AcquisitionIdV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RuntimeAcquisitionV1 {
    pub id: AcquisitionIdV1,
    pub runtime: String,
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for RuntimeAcquisitionV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.id
            .collect_issues(&join_field_path(prefix, "id"), collector);
    }
}

/// Complete `GET /state` snapshot body (`SessionStateSnapshot`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionStateSnapshot {
    #[serde(default)]
    pub todos: Vec<TodoSnapshot>,
    #[serde(default)]
    pub flags: Vec<FlagEntry>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    pub active_facet: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_plan: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_backoff: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_cooldown: Option<Value>,
    #[serde(default)]
    pub adventurous_handoff_active: bool,
    #[serde(default)]
    pub available_models: Vec<crate::AvailableModelEntry>,
    #[serde(default)]
    pub available_skills: Vec<String>,
    #[serde(default)]
    pub available_subagents: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction_observation: Option<CompactionObservationV1>,
    #[serde(default)]
    pub config_precedence_warnings: Vec<Value>,
    #[serde(default)]
    pub context_clear_disabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_usage: Option<ContextUsageSnapshot>,
    #[serde(default)]
    pub conversation_updates: Vec<ConversationUpdateV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_goal: Option<CurrentGoal>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_limits: Option<GoalDriverLimitsSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd_stack_depth: Option<u32>,
    #[serde(default)]
    pub handoff_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_compaction_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_provider_wait: Option<Value>,
    #[serde(default)]
    pub mcp_servers: Vec<McpServerStatusEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_groups: Option<crate::ModelGroupCatalogV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_options: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub most_recent_assistant_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_context: Option<Value>,
    #[serde(default)]
    pub notification_handoffs: Vec<Value>,
    #[serde(default)]
    pub pending_interrogatives: Vec<DaemonEvent>,
    #[serde(default)]
    pub plugin_config: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_cwd: Option<String>,
    #[serde(default)]
    pub provider_notices: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_acquisition: Option<RuntimeAcquisitionV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub served_model: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_dir: Option<String>,
    #[serde(default)]
    pub session_starred: bool,
    #[serde(default)]
    pub session_title: String,
    #[serde(default)]
    pub skill_load_warnings: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_control: Option<SourceControlSnapshot>,
    #[serde(default)]
    pub subagent_active_backoffs: Vec<Value>,
    #[serde(default)]
    pub symlink_warnings: Vec<Value>,
    #[serde(default)]
    pub systemic_failure: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_provider_rule_stats: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_applied: Option<bool>,
    #[serde(default)]
    pub turn_in_flight: bool,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for SessionStateSnapshot {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.available_models.collect_issues(&join_field_path(prefix, "available_models"), collector);
        self.model_groups.collect_issues(&join_field_path(prefix, "model_groups"), collector);
        self.todos
            .collect_issues(&join_field_path(prefix, "todos"), collector);
        self.flags
            .collect_issues(&join_field_path(prefix, "flags"), collector);
        self.compaction_observation.collect_issues(
            &join_field_path(prefix, "compaction_observation"),
            collector,
        );
        self.context_usage
            .collect_issues(&join_field_path(prefix, "context_usage"), collector);
        self.conversation_updates
            .collect_issues(&join_field_path(prefix, "conversation_updates"), collector);
        self.current_goal
            .collect_issues(&join_field_path(prefix, "current_goal"), collector);
        self.goal_limits
            .collect_issues(&join_field_path(prefix, "goal_limits"), collector);
        self.mcp_servers
            .collect_issues(&join_field_path(prefix, "mcp_servers"), collector);
        self.pending_interrogatives.collect_issues(
            &join_field_path(prefix, "pending_interrogatives"),
            collector,
        );
        self.runtime_acquisition.collect_issues(
            &join_field_path(prefix, "runtime_acquisition"),
            collector,
        );
        self.source_control
            .collect_issues(&join_field_path(prefix, "source_control"), collector);
    }
}

/// Complete `GET /daemon-state` catalog publication (`DaemonCatalogV1`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DaemonCatalogV1 {
    pub version: i32,
    pub daemon_epoch: String,
    pub catalog_revision: String,
    #[serde(default)]
    pub domains: Vec<String>,
    #[serde(default)]
    pub facets: Vec<Value>,
    #[serde(default)]
    pub models: Vec<crate::DaemonCatalogModelV1>,
    #[serde(default)]
    pub skills: Vec<Value>,
    #[serde(default)]
    pub subagents: Vec<Value>,
    #[serde(default)]
    pub tools: Vec<Value>,
    #[serde(default)]
    pub mcp: Vec<Value>,
    #[serde(default)]
    pub extensions: Vec<Value>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for DaemonCatalogV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        self.models.collect_issues(&join_field_path(prefix, "models"), collector);
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

// ============================================================================
// Fleet Types (fleet-event-schema.json)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct FleetAvailabilityV1 {
    #[serde(default)]
    pub read: bool,
    #[serde(default)]
    pub history: bool,
    #[serde(default)]
    pub resume: bool,
    #[serde(default)]
    pub stop: bool,
    #[serde(default)]
    pub reap: bool,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for FleetAvailabilityV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FleetProjectV1 {
    pub id: String,
    pub path: String,
    pub configuration_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_kind: Option<String>,
    #[serde(default)]
    pub launch_modes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_required: Option<bool>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for FleetProjectV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FleetSessionV1 {
    pub id: String,
    pub project_id: String,
    pub lifecycle_state: String,
    pub launch_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daemon_epoch: Option<String>,
    #[serde(default)]
    pub availability: FleetAvailabilityV1,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_provenance: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub busy: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_at: Option<String>,
    #[serde(default = "default_fleet_freshness")]
    pub freshness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_identity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_identity: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

fn default_fleet_freshness() -> String {
    "unknown".to_string()
}

impl WireStrict for FleetSessionV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.availability
            .collect_issues(&join_field_path(prefix, "availability"), collector);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FleetCatalogV1 {
    pub version: u16,
    pub fleet_epoch: String,
    pub cursor: String,
    pub generated_at: String,
    pub name: String,
    pub version_name: String,
    #[serde(default)]
    pub features: Vec<String>,
    #[serde(default)]
    pub projects: Vec<FleetProjectV1>,
    #[serde(default)]
    pub sessions: Vec<FleetSessionV1>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for FleetCatalogV1 {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
        self.projects
            .collect_issues(&join_field_path(prefix, "projects"), collector);
        self.sessions
            .collect_issues(&join_field_path(prefix, "sessions"), collector);
    }
}

// ============================================================================
// Core HTTP Request / Response Wire Types (Daemon REST API)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnauthorizedResponse {
    pub code: String,
    pub message: String,
}

impl UnauthorizedResponse {
    pub fn bearer_required() -> Self {
        Self {
            code: "unauthorized".to_string(),
            message: "missing or invalid bearer token".to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ClientProtocolErrorBody {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorBody {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_seconds: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HealthResponse {
    pub session_id: String,
    pub pid: u32,
    pub port: u16,
    pub project_path: String,
    pub parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process_start_token: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_title: Option<String>,
    pub started_at: String,
    pub last_heartbeat_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VersionResponse {
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientOperationContextV1 {
    pub daemon_epoch: String,
    pub window: String,
    pub operation: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ClientOperationResultV1 {
    pub daemon_epoch: String,
    pub window_id: String,
    pub operation: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub committed_cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ClientProtocolErrorBody>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptImagePart {
    pub media_type: String,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptRequest {
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<PromptImagePart>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tool_turns: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_context: Option<ClientOperationContextV1>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PendingTurnInputItem {
    pub id: String,
    pub admission_prompt_id: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<PromptImagePart>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for PendingTurnInputItem {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompactAccepted {
    pub compaction_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resulting_cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_revision: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for CompactAccepted {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompactQueued {
    pub queued: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_compaction_id: Option<String>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

impl WireStrict for CompactQueued {
    fn collect_issues(&self, prefix: &str, collector: &mut WireIssueCollector) {
        collector.record_unknown_fields(prefix, &self.unknown_fields);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PromptAccepted {
    pub prompt_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_item: Option<PendingTurnInputItem>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resolved_references: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_result: Option<ClientOperationResultV1>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PluginStatusEntry {
    pub name: String,
    pub version: String,
    pub package_digest: String,
    pub state: Value,
    #[serde(default)]
    pub capabilities: Vec<String>,
    pub provenance: Value,
    #[serde(default)]
    pub tool_names: Vec<String>,
    pub skill_count: u32,
    pub facet_count: u32,
    pub subagent_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health: Option<PluginHealthSnapshot>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PluginsStatusResponse {
    pub plugins: Vec<PluginStatusEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_path_fingerprint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionHistorySnapshot {
    pub session_id: String,
    pub history_revision: u64,
    pub total_projected_items: u64,
    pub offset: u64,
    pub limit: u64,
    #[serde(default)]
    pub items: Vec<Value>,
    #[serde(default, flatten, skip_serializing_if = "BTreeMap::is_empty")]
    pub unknown_fields: BTreeMap<String, Value>,
}

// ============================================================================
// Internal Tagged Serde Helpers
// ============================================================================

pub(crate) fn serialize_tagged<T, S>(
    tag_value: &str,
    body: &T,
    serializer: S,
) -> Result<S::Ok, S::Error>
where
    T: Serialize,
    S: serde::Serializer,
{
    let mut val = serde_json::to_value(body).map_err(serde::ser::Error::custom)?;
    match &mut val {
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len() + 1);
            out.insert("type".to_string(), Value::String(tag_value.to_string()));
            for (k, v) in std::mem::take(map) {
                if k != "type" {
                    out.insert(k, v);
                }
            }
            Value::Object(out).serialize(serializer)
        }
        _ => Err(serde::ser::Error::custom(
            "internally tagged variant body must serialize to a JSON object",
        )),
    }
}

pub(crate) fn deserialize_variant_body<T>(mut raw: Value) -> Result<T, serde_json::Error>
where
    T: serde::de::DeserializeOwned,
{
    if let Value::Object(ref mut map) = raw {
        map.remove("type");
    }
    serde_json::from_value(raw)
}

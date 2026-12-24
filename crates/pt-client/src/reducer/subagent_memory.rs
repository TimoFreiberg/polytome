//! Count heap allocations reachable from raw subagent history. Inline fields
//! are charged by their containing struct or collection, including spare slots.
//! Live overlays, jobs and catalogs aren't populated by this projection.
//! Activity groups are materialized only for the response, never cached.
use super::{
    StepBlock, SubagentHistoryProjector, TranscriptSlot, TurnCompletionState, TurnTracker,
};
use serde_json::Value;
use std::collections::HashMap;
use std::mem::size_of;

fn optional_string(value: &Option<String>) -> usize {
    value.as_ref().map_or(0, String::capacity)
}

fn vec_bytes<T>(values: &Vec<T>) -> usize {
    values.capacity() * size_of::<T>()
}

fn map_bytes<K, V>(map: &HashMap<K, V>) -> usize {
    // Include control bytes and the empty buckets reserved by the hash table.
    (map.capacity() * 8).div_ceil(7) * (size_of::<(K, V)>() + 1)
}

fn tree_bytes<K, V>(len: usize) -> usize {
    // BTreeMap doesn't expose capacity. Allow half-full nodes and at least
    // one full node for a nonempty tree, including child pointers.
    if len == 0 {
        return 0;
    }
    (len * 2).max(11) * (size_of::<K>() + size_of::<V>() + size_of::<usize>())
}

fn json_heap(value: &Value) -> usize {
    match value {
        Value::String(s) => s.capacity(),
        Value::Array(values) => vec_bytes(values) + values.iter().map(json_heap).sum::<usize>(),
        Value::Object(map) => {
            tree_bytes::<String, Value>(map.len())
                + map
                    .iter()
                    .map(|(key, value)| key.capacity() + json_heap(value))
                    .sum::<usize>()
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => 0,
    }
}

fn turn_heap(turn: &TurnTracker) -> usize {
    let mut bytes = turn.turn_id.capacity()
        + optional_string(&turn.prompt_id)
        + optional_string(&turn.active_thinking);
    bytes += match &turn.completion {
        TurnCompletionState::InProgress { phase, .. } => optional_string(phase),
        TurnCompletionState::CompletedCollapsed { superseded_by, .. } => {
            optional_string(superseded_by)
        }
        TurnCompletionState::Cancelled { reason, .. } => optional_string(reason),
        TurnCompletionState::Failed {
            error_message, raw, ..
        } => error_message.capacity() + raw.as_ref().map_or(0, json_heap),
    };
    if let Some(prompt) = &turn.user_prompt {
        bytes += prompt.text.capacity()
            + optional_string(&prompt.submitted_at)
            + vec_bytes(&prompt.attachments);
        for image in &prompt.attachments {
            bytes += optional_string(&image.attachment_id)
                + image.media_type.capacity()
                + optional_string(&image.availability)
                + optional_string(&image.text_fallback);
        }
    }
    bytes += tree_bytes::<u64, super::CommittedStep>(turn.committed.len());
    for step in turn.committed.values() {
        bytes += vec_bytes(&step.blocks);
        for block in &step.blocks {
            let (StepBlock::Text(s) | StepBlock::Tool(s)) = block;
            bytes += s.capacity();
        }
    }
    bytes += map_bytes(&turn.tools) + map_bytes(&turn.tool_results);
    for (id, tool) in &turn.tools {
        let detail = &tool.detail;
        bytes += id.capacity()
            + detail.tool_use_id.capacity()
            + detail.tool_name.capacity()
            + detail.summary_label.capacity()
            + json_heap(&detail.input_json)
            + optional_string(&detail.output_text)
            + detail.diff_preview.as_ref().map_or(0, json_heap);
        for (input, _) in tool.committed_input.iter().chain(&tool.live_input) {
            bytes += json_heap(input);
        }
    }
    for (id, result) in &turn.tool_results {
        bytes += id.capacity() + optional_string(&result.content);
    }
    bytes
}

impl SubagentHistoryProjector {
    pub fn approx_bytes(&self) -> usize {
        let r = &self.reducer;
        let mut bytes = size_of::<Self>()
            + self.handle.capacity()
            + optional_string(&self.model)
            + optional_string(&self.subagent_type)
            + self.status.capacity()
            + r.metadata.session_id.capacity()
            + r.metadata.session_key.capacity()
            + r.metadata.host_id.capacity()
            + r.permission_monitor.capacity()
            + r.tracked_cwd.capacity()
            + vec_bytes(&r.cwd_stack)
            + r.cwd_stack.iter().map(String::capacity).sum::<usize>();
        bytes += map_bytes(&self.image_refs_by_prompt);
        for (id, images) in &self.image_refs_by_prompt {
            bytes += id.capacity() + vec_bytes(images);
            for image in images {
                bytes += image.media_type.capacity()
                    + image.availability.capacity()
                    + optional_string(&image.text_fallback);
            }
        }
        bytes += vec_bytes(&r.slots)
            + map_bytes(&r.turns)
            + map_bytes(&r.markers)
            + r.history_seen.capacity() * (size_of::<u64>() + 2)
            + tree_bytes::<u64, u64>(r.history_item_fingerprints.len());
        for slot in &r.slots {
            let (TranscriptSlot::Turn(id)
            | TranscriptSlot::Marker(id)
            | TranscriptSlot::Unknown(id)) = slot;
            bytes += id.capacity();
        }
        for (id, turn) in &r.turns {
            bytes += id.capacity() + turn_heap(turn);
        }
        for (id, marker) in &r.markers {
            bytes += id.capacity()
                + marker.id.capacity()
                + marker.label.capacity()
                + optional_string(&marker.rewind_target_id)
                + marker.detail.as_ref().map_or(0, json_heap);
        }
        bytes += map_bytes(&r.subagent_parent_turns);
        for (handle, (_, prompt)) in &r.subagent_parent_turns {
            bytes += handle.capacity() + optional_string(prompt);
        }
        bytes += map_bytes(&r.pending_evidence_calls) + vec_bytes(&r.evidence);
        for ((agent, id), call) in &r.pending_evidence_calls {
            bytes += optional_string(agent)
                + id.capacity()
                + call.call_id.capacity()
                + call.tool_name.capacity()
                + optional_string(&call.prompt_id)
                + optional_string(&call.subagent_id)
                + json_heap(&call.input);
        }
        for entry in &r.evidence {
            bytes += optional_string(&entry.call_id)
                + optional_string(&entry.prompt_id)
                + entry.abs_path.capacity()
                + optional_string(&entry.subagent_id);
        }
        bytes += map_bytes(&r.unknown_by_id)
            + vec_bytes(&r.unknown_order)
            + r.unknown_order.iter().map(String::capacity).sum::<usize>();
        for (id, diag) in &r.unknown_by_id {
            bytes += id.capacity()
                + diag.id.capacity()
                + diag.raw_json.capacity()
                + optional_string(&diag.emitted_at)
                + optional_string(&diag.wire_type)
                + vec_bytes(&diag.unhandled_field_paths)
                + diag
                    .unhandled_field_paths
                    .iter()
                    .map(String::capacity)
                    .sum::<usize>();
        }
        bytes
    }
}

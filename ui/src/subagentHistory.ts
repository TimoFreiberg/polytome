import type { TranscriptItem } from "./bridge-contract";
import type { SubagentHistoryResponse, SubagentToolResult } from "./responses";

export const MAX_SUBAGENT_HISTORY_PAGES = 64;

type TurnTranscriptItem = Extract<TranscriptItem, { kind: "turn" }>;

function sameSubagentTurn(
  prev: TurnTranscriptItem,
  next: TurnTranscriptItem,
): boolean {
  if (prev.turn_id && next.turn_id && prev.turn_id === next.turn_id) {
    return true;
  }
  if (prev.prompt_id && next.prompt_id && prev.prompt_id === next.prompt_id) {
    return true;
  }
  return false;
}

function groupsShareTool(
  a: TurnTranscriptItem["activity_groups"][number],
  b: TurnTranscriptItem["activity_groups"][number],
): boolean {
  if (a.items.length === 0 || b.items.length === 0) return false;
  const ids = new Set(a.items.map((item) => item.tool_use_id));
  return b.items.some((item) => ids.has(item.tool_use_id));
}

function allocateUniqueGroupId(baseId: string, usedIds: Set<string>): string {
  let suffix = 1;
  let candidate = `${baseId}#${suffix}`;
  while (usedIds.has(candidate)) {
    suffix += 1;
    candidate = `${baseId}#${suffix}`;
  }
  usedIds.add(candidate);
  return candidate;
}

function mergeActivityGroups(
  prevGroups: TurnTranscriptItem["activity_groups"],
  nextGroups: TurnTranscriptItem["activity_groups"],
): {
  groups: TurnTranscriptItem["activity_groups"];
  remappedIds: Map<string, string>;
} {
  const remappedIds = new Map<string, string>();
  if (nextGroups.length === 0) return { groups: prevGroups, remappedIds };
  if (prevGroups.length === 0) return { groups: nextGroups, remappedIds };
  const result = prevGroups.map((g) => ({ ...g, items: [...g.items] }));
  const indexById = new Map<string, number>();
  const usedIds = new Set<string>();
  result.forEach((g, idx) => {
    indexById.set(g.group_id, idx);
    usedIds.add(g.group_id);
  });
  for (const group of nextGroups) {
    const existingIdx = indexById.get(group.group_id);
    if (existingIdx === undefined) {
      usedIds.add(group.group_id);
      indexById.set(group.group_id, result.length);
      result.push({ ...group, items: [...group.items] });
    } else if (groupsShareTool(result[existingIdx]!, group)) {
      const target = result[existingIdx]!;
      const itemIndexById = new Map<string, number>();
      target.items.forEach((it, idx) => itemIndexById.set(it.tool_use_id, idx));
      for (const item of group.items) {
        const idx = itemIndexById.get(item.tool_use_id);
        if (idx === undefined) {
          itemIndexById.set(item.tool_use_id, target.items.length);
          target.items.push(item);
        } else {
          target.items[idx] = item;
        }
      }
      target.label = group.label || target.label;
      target.metric = group.metric ?? target.metric;
      target.in_progress = group.in_progress;
    } else {
      const uniqueId = allocateUniqueGroupId(group.group_id, usedIds);
      remappedIds.set(group.group_id, uniqueId);
      indexById.set(uniqueId, result.length);
      result.push({ ...group, group_id: uniqueId, items: [...group.items] });
    }
  }
  return { groups: result, remappedIds };
}

function defaultContentOrder(
  turn: TurnTranscriptItem,
): Array<{ prose_index: number } | { group_id: string }> {
  if (turn.content_order && turn.content_order.length > 0) {
    return [...turn.content_order];
  }
  const order: Array<{ prose_index: number } | { group_id: string }> = [];
  for (let i = 0; i < turn.pre_answer_prose.length; i += 1) {
    order.push({ prose_index: i });
  }
  for (const g of turn.activity_groups) {
    order.push({ group_id: g.group_id });
  }
  return order;
}

function mergeSubagentTurns(
  prev: TurnTranscriptItem,
  next: TurnTranscriptItem,
): TurnTranscriptItem {
  const preAnswerProse = [...prev.pre_answer_prose];
  const hasContentOrder =
    (prev.content_order && prev.content_order.length > 0) ||
    (next.content_order && next.content_order.length > 0);
  const contentOrder: Array<{ prose_index: number } | { group_id: string }> =
    hasContentOrder ? defaultContentOrder(prev) : [];
  const seenGroupIds = new Set<string>(
    contentOrder
      .filter((entry): entry is { group_id: string } => "group_id" in entry)
      .map((entry) => entry.group_id),
  );

  let finalAnswer = prev.final_answer_markdown;
  const nextHasIntermediate =
    next.pre_answer_prose.length > 0 || next.activity_groups.length > 0;
  if (prev.final_answer_markdown && nextHasIntermediate) {
    const promotedIdx = preAnswerProse.length;
    preAnswerProse.push(prev.final_answer_markdown);
    if (hasContentOrder) {
      contentOrder.push({ prose_index: promotedIdx });
    }
    finalAnswer = next.final_answer_markdown;
  } else if (next.final_answer_markdown !== null) {
    if (
      prev.final_answer_markdown &&
      prev.final_answer_markdown !== next.final_answer_markdown
    ) {
      finalAnswer = `${prev.final_answer_markdown}\n\n${next.final_answer_markdown}`;
    } else {
      finalAnswer = next.final_answer_markdown;
    }
  }

  const { groups: mergedGroups, remappedIds } = mergeActivityGroups(
    prev.activity_groups,
    next.activity_groups,
  );

  const proseOffset = preAnswerProse.length;
  preAnswerProse.push(...next.pre_answer_prose);
  if (hasContentOrder) {
    for (const entry of defaultContentOrder(next)) {
      if ("prose_index" in entry) {
        contentOrder.push({ prose_index: entry.prose_index + proseOffset });
      } else {
        const mappedId = remappedIds.get(entry.group_id) ?? entry.group_id;
        if (!seenGroupIds.has(mappedId)) {
          seenGroupIds.add(mappedId);
          contentOrder.push({ group_id: mappedId });
        }
      }
    }
  }

  return {
    ...prev,
    ...next,
    turn_id: prev.turn_id || next.turn_id,
    turn_index: prev.turn_index ?? next.turn_index,
    prompt_id: prev.prompt_id ?? next.prompt_id,
    generation: next.generation ?? prev.generation,
    rewind_target_id: prev.rewind_target_id ?? next.rewind_target_id,
    user_prompt: prev.user_prompt ?? next.user_prompt,
    started_at_ms: prev.started_at_ms ?? next.started_at_ms,
    ended_at_ms: next.ended_at_ms ?? prev.ended_at_ms,
    pre_answer_prose: preAnswerProse,
    ...(hasContentOrder ? { content_order: contentOrder } : {}),
    activity_groups: mergedGroups,
    final_answer_markdown: finalAnswer,
    completion: next.completion,
  };
}

export function mergeSubagentTranscriptItems(
  existing: TranscriptItem[],
  incoming: TranscriptItem[],
): TranscriptItem[] {
  if (incoming.length === 0) return existing;
  if (existing.length === 0) return [...incoming];
  const merged = [...existing];
  for (const item of incoming) {
    if (item.kind === "turn") {
      const existingIdx = merged.findIndex(
        (cur) => cur.kind === "turn" && sameSubagentTurn(cur, item),
      );
      if (existingIdx >= 0) {
        merged[existingIdx] = mergeSubagentTurns(
          merged[existingIdx] as TurnTranscriptItem,
          item,
        );
      } else {
        merged.push(item);
      }
    } else if (item.kind === "lifecycle_marker") {
      const existingIdx = merged.findIndex(
        (cur) => cur.kind === "lifecycle_marker" && cur.id === item.id,
      );
      if (existingIdx >= 0) {
        merged[existingIdx] = item;
      } else {
        merged.push(item);
      }
    } else {
      merged.push(item);
    }
  }
  return merged;
}

// Subagent history only supplies committed, untruncated results. As in
// apply_tool_result_by_id, ties keep the first output and Rust counts UTF-8 bytes.
const utf8 = new TextEncoder();

function richerOutput(
  previous: string | null | undefined,
  incoming: string | null,
) {
  if (!incoming) return previous ?? incoming;
  if (!previous) return incoming;
  return utf8.encode(incoming).length > utf8.encode(previous).length
    ? incoming
    : previous;
}

// A standalone page may contain only the result half of an invocation.
// Scope IDs to their prompt and leave the caller's prior snapshot untouched.
function reconcileToolResults(
  items: TranscriptItem[],
  results: SubagentToolResult[],
): TranscriptItem[] {
  const byPrompt = new Map<string, Map<string, SubagentToolResult>>();
  for (const result of results) {
    let tools = byPrompt.get(result.prompt_id);
    if (!tools) {
      tools = new Map();
      byPrompt.set(result.prompt_id, tools);
    }
    tools.set(result.tool_use_id, result);
  }
  return items.map((turn) => {
    if (turn.kind !== "turn") return turn;
    const tools = byPrompt.get(turn.prompt_id ?? turn.turn_id);
    if (!tools) return turn;
    const activity_groups = turn.activity_groups.map((group) => {
      if (!group.items.some((tool) => tools.has(tool.tool_use_id)))
        return group;
      const updated = group.items.map((tool) => {
        const result = tools.get(tool.tool_use_id);
        if (!result) return tool;
        return {
          ...tool,
          status:
            tool.status === "error" || result.is_error === true
              ? ("error" as const)
              : ("ok" as const),
          output_text: richerOutput(tool.output_text, result.output_text),
        };
      });
      return {
        ...group,
        items: updated,
        in_progress: updated.some((tool) => tool.status === "running"),
      };
    });
    return { ...turn, activity_groups };
  });
}

export interface SubagentHistoryPageResult {
  items: TranscriptItem[];
  nextOffset: number;
  truncated: boolean;
  nonAdvancing: boolean;
  pagesFetched: number;
}

export async function fetchSubagentHistoryPages(
  fetchPage: (offset: number) => Promise<SubagentHistoryResponse>,
  opts?: {
    initialItems?: TranscriptItem[];
    startOffset?: number;
    maxPages?: number;
  },
): Promise<SubagentHistoryPageResult> {
  const maxPages = Math.max(1, opts?.maxPages ?? MAX_SUBAGENT_HISTORY_PAGES);
  let items = opts?.initialItems ? [...opts.initialItems] : [];
  let offset = Math.max(0, opts?.startOffset ?? 0);
  let truncated = false;
  let nonAdvancing = false;
  let pagesFetched = 0;

  while (pagesFetched < maxPages) {
    const res = await fetchPage(offset);
    pagesFetched += 1;
    if (!res.unchanged) {
      items = res.cumulative
        ? [...res.items]
        : mergeSubagentTranscriptItems(items, res.items);
      if (res.unmatched_tool_results?.length) {
        items = reconcileToolResults(items, res.unmatched_tool_results);
      }
    }
    const pageCount =
      typeof res.message_count === "number" &&
      Number.isFinite(res.message_count) &&
      res.message_count >= 0
        ? res.message_count
        : 0;
    const baseOffset =
      typeof res.offset === "number" &&
      Number.isFinite(res.offset) &&
      res.offset >= 0
        ? res.offset
        : offset;
    const nextOffset = baseOffset + pageCount;
    truncated = Boolean(res.truncated);
    if (!truncated) {
      offset = Math.max(offset, nextOffset);
      break;
    }
    if (nextOffset <= offset) {
      nonAdvancing = true;
      offset = Math.max(offset, nextOffset);
      break;
    }
    offset = nextOffset;
  }

  return { items, nextOffset: offset, truncated, nonAdvancing, pagesFetched };
}

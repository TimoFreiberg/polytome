import type { TranscriptItem } from "./bridge-contract";
import type { SubagentHistoryResponse } from "./responses";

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

function mergeActivityGroups(
  prevGroups: TurnTranscriptItem["activity_groups"],
  nextGroups: TurnTranscriptItem["activity_groups"],
): TurnTranscriptItem["activity_groups"] {
  if (nextGroups.length === 0) return prevGroups;
  if (prevGroups.length === 0) return nextGroups;
  const result = prevGroups.map((g) => ({ ...g, items: [...g.items] }));
  const indexById = new Map<string, number>();
  result.forEach((g, idx) => indexById.set(g.group_id, idx));
  for (const group of nextGroups) {
    const existingIdx = indexById.get(group.group_id);
    if (existingIdx === undefined) {
      indexById.set(group.group_id, result.length);
      result.push({ ...group, items: [...group.items] });
    } else {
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
    }
  }
  return result;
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

  const proseOffset = preAnswerProse.length;
  preAnswerProse.push(...next.pre_answer_prose);
  if (hasContentOrder) {
    for (const entry of defaultContentOrder(next)) {
      if ("prose_index" in entry) {
        contentOrder.push({ prose_index: entry.prose_index + proseOffset });
      } else if (!seenGroupIds.has(entry.group_id)) {
        seenGroupIds.add(entry.group_id);
        contentOrder.push(entry);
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
    activity_groups: mergeActivityGroups(
      prev.activity_groups,
      next.activity_groups,
    ),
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

export interface SubagentHistoryPageResult {
  items: TranscriptItem[];
  nextOffset: number;
  truncated: boolean;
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
  let pagesFetched = 0;

  while (pagesFetched < maxPages) {
    const res = await fetchPage(offset);
    pagesFetched += 1;
    items = mergeSubagentTranscriptItems(items, res.items);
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
    if (!truncated || nextOffset <= offset) {
      offset = Math.max(offset, nextOffset);
      break;
    }
    offset = nextOffset;
  }

  return { items, nextOffset: offset, truncated, pagesFetched };
}

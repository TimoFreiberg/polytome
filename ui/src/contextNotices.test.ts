import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "./bridge-contract";
import {
  groupInjectedContextNotices,
  isHistoryLossNotice,
  isRoutineSystemNotice,
} from "./contextNotices";

function makeTurn(
  turnId: string,
  promptText: string,
  turnIndex?: number,
): TranscriptItem {
  return {
    kind: "turn",
    turn_id: turnId,
    turn_index: turnIndex,
    user_prompt: { text: promptText },
    pre_answer_prose: [],
    activity_groups: [],
    final_answer_markdown: "Done.",
    completion: { state: "completed_collapsed", duration_ms: 1000 },
  };
}

function makeMarker(
  id: string,
  markerType: Extract<TranscriptItem, { kind: "lifecycle_marker" }>["marker_type"],
  label: string,
  extra?: { rewind_target_id?: string | null; detail?: unknown },
): TranscriptItem {
  return {
    kind: "lifecycle_marker",
    id,
    marker_type: markerType,
    label,
    rewind_target_id: extra?.rewind_target_id ?? null,
    detail: extra?.detail,
  };
}

describe("contextNotices classification", () => {
  it("treats history-evicted and history-truncated markers as history-loss warnings, not routine notices", () => {
    const evicted = makeMarker("history-evicted", "system_notice", "Older history evicted", {
      detail: { kind: "history_evicted", evicted_turns: 4, max_retained_turns: 20 },
    }) as Extract<TranscriptItem, { kind: "lifecycle_marker" }>;
    const truncated = makeMarker("history-truncated", "system_notice", "History truncated", {
      detail: { kind: "history_truncated", loaded_items: 100, max_pages: 5 },
    }) as Extract<TranscriptItem, { kind: "lifecycle_marker" }>;
    const evictedByKind = makeMarker("custom-evict", "system_notice", "Evicted", {
      detail: { kind: "history_evicted" },
    }) as Extract<TranscriptItem, { kind: "lifecycle_marker" }>;
    const routine = makeMarker("marker-1", "system_notice", "Repository status", {
      detail: { reason: "git_status", body: "Branch: main" },
    }) as Extract<TranscriptItem, { kind: "lifecycle_marker" }>;
    const compaction = makeMarker("m-compact", "compaction", "Context compacted");

    expect(isHistoryLossNotice(evicted)).toBe(true);
    expect(isHistoryLossNotice(truncated)).toBe(true);
    expect(isHistoryLossNotice(evictedByKind)).toBe(true);
    expect(isHistoryLossNotice(routine)).toBe(false);

    expect(isRoutineSystemNotice(evicted)).toBe(false);
    expect(isRoutineSystemNotice(truncated)).toBe(false);
    expect(isRoutineSystemNotice(evictedByKind)).toBe(false);
    expect(isRoutineSystemNotice(routine)).toBe(true);
    expect(isRoutineSystemNotice(compaction)).toBe(false);
  });
});

describe("groupInjectedContextNotices", () => {
  it("returns flat chronological group when no turns exist yet", () => {
    const items: TranscriptItem[] = [
      makeMarker("m-1", "system_notice", "created", { detail: { kind: "created" } }),
      makeMarker("history-truncated", "system_notice", "History truncated", {
        detail: { kind: "history_truncated" },
      }),
      makeMarker("m-2", "system_notice", "Repository status", {
        detail: { reason: "git_status", body: "Clean" },
      }),
    ];

    const groups = groupInjectedContextNotices(items);
    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe("flat");
    expect(groups[0].label).toBeNull();
    expect(groups[0].notices.map((n) => n.id)).toEqual(["m-1", "m-2"]);
  });

  it("groups notices into Session start and per-turn buckets", () => {
    const items: TranscriptItem[] = [
      makeMarker("m-created", "system_notice", "created"),
      makeMarker("m-repo", "system_notice", "Repository status"),
      makeTurn("t1", "Inspect the reducer"),
      makeMarker("m-ref", "system_notice", "File reference: reducer.rs", {
        rewind_target_id: "t1",
      }),
      makeMarker("m-between", "system_notice", "Time context"),
      makeTurn("t2", "Ship the fix"),
      makeMarker("m-after", "system_notice", "Resumed from a different directory"),
      makeMarker("m-compact", "compaction", "Context compacted"),
    ];

    const groups = groupInjectedContextNotices(items);
    expect(groups.map((g) => ({ key: g.key, label: g.label, ids: g.notices.map((n) => n.id) }))).toEqual([
      {
        key: "session-start",
        label: "Session start",
        ids: ["m-created", "m-repo"],
      },
      {
        key: "turn:t1",
        label: "Turn 1: Inspect the reducer",
        ids: ["m-ref"],
      },
      {
        key: "turn:t2",
        label: "Turn 2: Ship the fix",
        ids: ["m-between", "m-after"],
      },
    ]);
  });

  it("returns empty array when no routine system notices exist", () => {
    const items: TranscriptItem[] = [
      makeMarker("history-evicted", "system_notice", "Older history evicted"),
      makeTurn("t1", "Hello"),
      makeMarker("m-compact", "compaction", "Context compacted"),
    ];
    expect(groupInjectedContextNotices(items)).toEqual([]);
  });
});

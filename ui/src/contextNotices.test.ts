import { describe, expect, it } from "vitest";
import type { SystemNoticeKind, TranscriptItem } from "./bridge-contract";
import {
  formatUnexpectedSystemNoticeLabel,
  groupInjectedContextNotices,
  isHistoryLossNotice,
  isHookWarningNotice,
  isRoutineSystemNotice,
  isUnexpectedSystemNotice,
  type LifecycleMarker,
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
  markerType: LifecycleMarker["marker_type"],
  label: string,
  extra?: {
    notice_kind?: SystemNoticeKind | null;
    rewind_target_id?: string | null;
    detail?: unknown;
  },
): LifecycleMarker {
  return {
    kind: "lifecycle_marker",
    id,
    marker_type: markerType,
    notice_kind: extra?.notice_kind,
    label,
    rewind_target_id: extra?.rewind_target_id ?? null,
    detail: extra?.detail,
  };
}

describe("contextNotices classification", () => {
  it("treats history-evicted and history-truncated markers as history-loss warnings, not routine notices or errors", () => {
    const evicted = makeMarker("history-evicted", "system_notice", "Older history evicted", {
      notice_kind: "history_warning",
      detail: { kind: "history_evicted", evicted_turns: 4, max_retained_turns: 20 },
    });
    const truncated = makeMarker("history-truncated", "system_notice", "History truncated", {
      notice_kind: "history_warning",
      detail: { kind: "history_truncated", loaded_items: 100, max_pages: 5 },
    });
    const evictedByKind = makeMarker("custom-evict", "system_notice", "Evicted", {
      detail: { kind: "history_evicted" },
    });
    const legacyEvictedById = makeMarker(
      "history-evicted",
      "system_notice",
      "Older history evicted",
    );
    const legacyTruncatedById = makeMarker(
      "history-truncated",
      "system_notice",
      "History truncated",
    );
    const routineReminder = makeMarker("marker-1", "system_notice", "Repository status", {
      notice_kind: "system_reminder",
      detail: { reason: "git_status", body: "Branch: main" },
    });
    const routineCreated = makeMarker("marker-0", "system_notice", "created", {
      notice_kind: "session_lifecycle",
      detail: { kind: "created", session_id: "s1" },
    });
    const compaction = makeMarker("m-compact", "compaction", "Context compacted");

    expect(isHistoryLossNotice(evicted)).toBe(true);
    expect(isHistoryLossNotice(truncated)).toBe(true);
    expect(isHistoryLossNotice(evictedByKind)).toBe(true);
    expect(isHistoryLossNotice(legacyEvictedById)).toBe(true);
    expect(isHistoryLossNotice(legacyTruncatedById)).toBe(true);
    expect(isHistoryLossNotice(routineReminder)).toBe(false);
    expect(isHistoryLossNotice(routineCreated)).toBe(false);

    expect(isRoutineSystemNotice(evicted)).toBe(false);
    expect(isRoutineSystemNotice(truncated)).toBe(false);
    expect(isRoutineSystemNotice(evictedByKind)).toBe(false);
    expect(isRoutineSystemNotice(legacyEvictedById)).toBe(false);
    expect(isRoutineSystemNotice(legacyTruncatedById)).toBe(false);
    expect(isRoutineSystemNotice(routineReminder)).toBe(true);
    expect(isRoutineSystemNotice(routineCreated)).toBe(true);
    expect(isRoutineSystemNotice(compaction)).toBe(false);

    expect(isUnexpectedSystemNotice(evicted)).toBe(false);
    expect(isUnexpectedSystemNotice(truncated)).toBe(false);
    expect(isUnexpectedSystemNotice(evictedByKind)).toBe(false);
    expect(isUnexpectedSystemNotice(legacyEvictedById)).toBe(false);
    expect(isUnexpectedSystemNotice(legacyTruncatedById)).toBe(false);
    expect(isUnexpectedSystemNotice(routineReminder)).toBe(false);
    expect(isUnexpectedSystemNotice(routineCreated)).toBe(false);
    expect(isUnexpectedSystemNotice(compaction)).toBe(false);
  });

  it("treats unfamiliar lifecycle kinds as inspectable errors, not routine notices", () => {
    const unknownWithKind = makeMarker("m-unk-1", "system_notice", "Unrecognized session lifecycle notice: migrated", {
      notice_kind: "unknown_lifecycle",
      detail: { kind: "migrated", text: "Session migrated" },
    });
    const unknownWithoutTag = makeMarker("m-unk-2", "system_notice", "forked", {
      detail: { kind: "forked", session_id: "s2" },
    });
    const unknownMismatchTag = makeMarker("m-unk-3", "system_notice", "created", {
      notice_kind: "unknown_lifecycle",
      detail: { kind: "created" },
    });
    const unknownCollidingTruncated = makeMarker("m-unk-4", "system_notice", "history_truncated", {
      notice_kind: "unknown_lifecycle",
      detail: { kind: "history_truncated", text: "Server truncated history", session_id: "s1" },
    });
    const unknownCollidingEvicted = makeMarker("m-unk-5", "system_notice", "history_evicted", {
      notice_kind: "unknown_lifecycle",
      detail: { kind: "history_evicted", text: "Server evicted history", session_id: "s1" },
    });

    for (const marker of [
      unknownWithKind,
      unknownWithoutTag,
      unknownMismatchTag,
      unknownCollidingTruncated,
      unknownCollidingEvicted,
    ]) {
      expect(isHistoryLossNotice(marker)).toBe(false);
      expect(isRoutineSystemNotice(marker)).toBe(false);
      expect(isUnexpectedSystemNotice(marker)).toBe(true);
    }

    expect(formatUnexpectedSystemNoticeLabel(unknownWithKind)).toBe(
      "Unrecognized session lifecycle notice: migrated",
    );
    expect(formatUnexpectedSystemNoticeLabel(unknownWithoutTag)).toBe(
      "Unrecognized session lifecycle notice: forked",
    );
    expect(formatUnexpectedSystemNoticeLabel(unknownCollidingTruncated)).toBe(
      "Unrecognized session lifecycle notice: history_truncated",
    );
    expect(formatUnexpectedSystemNoticeLabel(unknownCollidingEvicted)).toBe(
      "Unrecognized session lifecycle notice: history_evicted",
    );
  });

  it("treats malformed or missing system_notice details as inspectable errors, not routine notices", () => {
    const malformedCases = [
      makeMarker("m-none", "system_notice", "Missing detail"),
      makeMarker("m-null", "system_notice", "Null detail", { detail: null }),
      makeMarker("m-str", "system_notice", "String detail", { detail: "raw" }),
      makeMarker("m-arr", "system_notice", "Array detail", { detail: ["a"] }),
      makeMarker("m-empty-obj", "system_notice", "Empty object", { detail: {} }),
      makeMarker("m-empty-reason", "system_notice", "Empty reason", {
        notice_kind: "system_reminder",
        detail: { reason: "   ", body: "hello" },
      }),
      makeMarker("m-no-body", "system_notice", "Missing body", {
        notice_kind: "system_reminder",
        detail: { reason: "git_status" },
      }),
      makeMarker("m-bad-slug", "system_notice", "Numeric slug", {
        notice_kind: "system_reminder",
        detail: { reason: "git_status", body: "Clean", slug: 42 },
      }),
      makeMarker("m-bad-session-id", "system_notice", "Numeric session_id", {
        notice_kind: "session_lifecycle",
        detail: { kind: "created", session_id: 123 },
      }),
    ];

    for (const marker of malformedCases) {
      expect(isRoutineSystemNotice(marker)).toBe(false);
      expect(isUnexpectedSystemNotice(marker)).toBe(true);
    }

    expect(formatUnexpectedSystemNoticeLabel(malformedCases[0])).toBe(
      "Malformed system notice: Missing detail",
    );
  });
});

describe("groupInjectedContextNotices", () => {
  it("returns flat chronological group when no turns exist yet and excludes errors and warnings", () => {
    const items: TranscriptItem[] = [
      makeMarker("m-1", "system_notice", "created", { detail: { kind: "created" } }),
      makeMarker("history-truncated", "system_notice", "History truncated", {
        detail: { kind: "history_truncated" },
      }),
      makeMarker("m-bad", "system_notice", "migrated", {
        notice_kind: "unknown_lifecycle",
        detail: { kind: "migrated" },
      }),
      makeMarker("m-malformed", "system_notice", "Broken", {
        detail: { unexpected: true },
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

  it("groups routine notices into Session start and per-turn buckets", () => {
    const items: TranscriptItem[] = [
      makeMarker("m-created", "system_notice", "created", {
        detail: { kind: "created" },
      }),
      makeMarker("m-repo", "system_notice", "Repository status", {
        detail: { reason: "git_status", body: "Branch: main" },
      }),
      makeTurn("t1", "Inspect the reducer"),
      makeMarker("m-ref", "system_notice", "File reference: reducer.rs", {
        rewind_target_id: "t1",
        detail: { reason: "file_ref", body: "fn main() {}" },
      }),
      makeMarker("m-between", "system_notice", "Time context", {
        detail: { reason: "time_context", body: "UTC" },
      }),
      makeTurn("t2", "Ship the fix"),
      makeMarker("m-after", "system_notice", "Resumed from a different directory", {
        detail: { reason: "resumed_from_different_directory", body: "/tmp" },
      }),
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

  it("keeps hook_warning notices visible in the main transcript without misclassifying them as malformed", () => {
    const hookWarning = makeMarker(
      "hook-warning-1234",
      "system_notice",
      "Hook 'guard' blocked (pre_model_turn): missing approval (×3)",
      {
        notice_kind: "hook_warning",
        detail: {
          kind: "hook_warning",
          hook_name: "guard",
          event_type: "pre_model_turn",
          outcome: "blocked",
          count: 3,
        },
      },
    );
    expect(isHookWarningNotice(hookWarning)).toBe(true);
    expect(isHistoryLossNotice(hookWarning)).toBe(false);
    expect(isRoutineSystemNotice(hookWarning)).toBe(false);
    expect(isUnexpectedSystemNotice(hookWarning)).toBe(false);
    expect(groupInjectedContextNotices([hookWarning])).toEqual([]);
  });

  it("returns empty array when no routine system notices exist", () => {
    const items: TranscriptItem[] = [
      makeMarker("history-evicted", "system_notice", "Older history evicted"),
      makeMarker("m-unknown", "system_notice", "migrated", { detail: { kind: "migrated" } }),
      makeTurn("t1", "Hello"),
      makeMarker("m-compact", "compaction", "Context compacted"),
    ];
    expect(groupInjectedContextNotices(items)).toEqual([]);
  });
});

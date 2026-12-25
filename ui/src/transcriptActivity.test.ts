import { describe, expect, it } from "vitest";
import type { DeterministicActivityGroup } from "./bridge-contract";
import {
  canToggleTurnActivity,
  computeTurnActivityToggle,
  countTurnActivitySteps,
  createJumpHistoryProgressTracker,
  fmtDurationLabel,
  fmtElapsed,
  formatCompletedTurnSummary,
  formatStepCountLabel,
  formatUnknownWireSummary,
  formatUnknownWireValue,
  isTurnActivityExpanded,
  isTurnActivityVisible,
  resolveTranscriptJumpTarget,
  shouldRevealActivityForTranscriptJump,
  transcriptJumpSection,
} from "./transcriptActivity";

function makeGroup(
  groupId: string,
  kind: DeterministicActivityGroup["kind"],
  items: Array<{ tool_name: string; category: DeterministicActivityGroup["kind"] }>,
): DeterministicActivityGroup {
  return {
    group_id: groupId,
    kind,
    label: `${kind} group`,
    in_progress: false,
    items: items.map((item, idx) => ({
      tool_use_id: `${groupId}-${idx}`,
      tool_name: item.tool_name,
      category: item.category,
      status: "ok",
      summary_label: item.tool_name,
      input_json: {},
    })),
  };
}

describe("turn durations", () => {
  it.each([
    [59, "59s"],
    [60, "1m 0s"],
    [3599, "59m 59s"],
    [3600, "1h 0m 0s"],
    [3912, "1h 5m 12s"],
    [7204, "2h 0m 4s"],
  ] as const)("formats %i seconds consistently", (seconds, expected) => {
    expect(fmtElapsed(seconds * 1000)).toBe(expected);
    expect(fmtDurationLabel(seconds * 1000)).toBe(`Worked for ${expected}`);
  });

  it("floors live time and rounds completed time at the hour boundary", () => {
    expect(fmtElapsed(3_599_500)).toBe("59m 59s");
    expect(fmtDurationLabel(3_599_500)).toBe("Worked for 1h 0m 0s");
  });
});

describe("formatCompletedTurnSummary", () => {
  it("combines duration and concise 1-2 category phrasing", () => {
    const groups = [
      makeGroup("g-read", "read", [
        { tool_name: "read_file", category: "read" },
        { tool_name: "read_file", category: "read" },
        { tool_name: "read_file", category: "read" },
      ]),
      makeGroup("g-shell", "shell", [
        { tool_name: "shell", category: "shell" },
        { tool_name: "shell", category: "shell" },
      ]),
    ];

    expect(
      formatCompletedTurnSummary({
        activity_groups: groups,
        completion: { state: "completed_collapsed", duration_ms: 14_000 },
      }),
    ).toEqual({
      primary: "Worked for 14s",
      detail: "Read 3 files, ran 2 commands",
    });
  });

  it("falls back to total step count for broad multi-category runs", () => {
    const groups = [
      makeGroup("g-think", "other", [
        { tool_name: "thinking", category: "other" },
      ]),
      makeGroup("g-read", "read", [
        { tool_name: "read_file", category: "read" },
        { tool_name: "read_file", category: "read" },
      ]),
      makeGroup("g-edit", "edit", [
        { tool_name: "edit_file", category: "edit" },
      ]),
      makeGroup("g-shell", "shell", [
        { tool_name: "shell", category: "shell" },
        { tool_name: "shell", category: "shell" },
      ]),
    ];

    expect(countTurnActivitySteps(groups)).toEqual({
      toolSteps: 5,
      thinkingSteps: 1,
      totalSteps: 6,
    });
    expect(
      formatCompletedTurnSummary({
        activity_groups: groups,
        completion: { state: "completed_collapsed", duration_ms: 14_000 },
      }),
    ).toEqual({
      primary: "Worked for 14s",
      detail: "6 steps",
    });
  });

  it("summarizes thinking-only turns clearly", () => {
    const groups = [
      makeGroup("g-think", "other", [
        { tool_name: "thinking", category: "other" },
        { tool_name: "thinking", category: "other" },
      ]),
    ];

    expect(
      formatCompletedTurnSummary({
        activity_groups: groups,
        completion: { state: "completed_collapsed", duration_ms: 6_000 },
      }),
    ).toEqual({
      primary: "Worked for 6s",
      detail: "2 thinking steps",
    });
  });

  it("uses activity summary as primary when duration is unknown", () => {
    const groups = [
      makeGroup("g-read", "read", [
        { tool_name: "read_file", category: "read" },
      ]),
      makeGroup("g-edit", "edit", [
        { tool_name: "edit_file", category: "edit" },
        { tool_name: "edit_file", category: "edit" },
      ]),
    ];

    expect(
      formatCompletedTurnSummary({
        activity_groups: groups,
        completion: { state: "completed_collapsed", duration_ms: null },
      }),
    ).toEqual({
      primary: "Read 1 file, edited 2 files",
      detail: "",
    });
  });

  it("falls back to started_at_ms/ended_at_ms when completion.duration_ms is null", () => {
    const groups = [
      makeGroup("g-other", "other", [
        { tool_name: "screenshot", category: "other" },
      ]),
    ];

    expect(
      formatCompletedTurnSummary({
        activity_groups: groups,
        started_at_ms: 1_000_000,
        ended_at_ms: 1_012_000,
        completion: { state: "completed_collapsed", duration_ms: null },
      }),
    ).toEqual({
      primary: "Worked for 12s",
      detail: "1 step",
    });
  });

  it("renders calm duration-only label when turn has no tool or thinking steps", () => {
    expect(
      formatCompletedTurnSummary({
        activity_groups: [],
        completion: { state: "completed_collapsed", duration_ms: 5_000 },
      }),
    ).toEqual({
      primary: "Worked for 5s",
      detail: "",
    });

    expect(
      formatCompletedTurnSummary({
        activity_groups: [],
        completion: { state: "completed_collapsed", duration_ms: null },
      }),
    ).toEqual({
      primary: "Worked",
      detail: "",
    });
  });

  it("formats step count labels for failed/cancelled turns", () => {
    expect(formatStepCountLabel([])).toBe("");
    expect(
      formatStepCountLabel([
        makeGroup("g1", "shell", [{ tool_name: "shell", category: "shell" }]),
      ]),
    ).toBe("1 step");
  });
});

describe("isTurnActivityExpanded", () => {
  it("keeps in_progress turns expanded by default and allows manual collapse", () => {
    expect(isTurnActivityExpanded("in_progress", "t1", {}, {})).toBe(true);
    expect(isTurnActivityExpanded("in_progress", "t1", { t1: false }, {})).toBe(
      false,
    );
    expect(isTurnActivityExpanded("in_progress", "t1", { t1: true }, {})).toBe(
      true,
    );
  });

  it("collapses completed, failed, and cancelled turns by default", () => {
    expect(isTurnActivityExpanded("completed_collapsed", "t1", {}, {})).toBe(
      false,
    );
    expect(isTurnActivityExpanded("failed", "t1", {}, {})).toBe(false);
    expect(isTurnActivityExpanded("cancelled", "t1", {}, {})).toBe(false);
  });

  it("collapses cleanly on completion unless the user explicitly expanded it", () => {
    // Untouched while running -> collapses cleanly on completion.
    expect(isTurnActivityExpanded("completed_collapsed", "t1", {}, {})).toBe(
      false,
    );
    // Explicitly collapsed while running -> stays collapsed on completion.
    expect(
      isTurnActivityExpanded("completed_collapsed", "t1", { t1: false }, {}),
    ).toBe(false);
    // Explicitly expanded while running -> stays expanded on completion.
    expect(
      isTurnActivityExpanded("completed_collapsed", "t1", { t1: true }, {}),
    ).toBe(true);
    // Explicit post-completion toggle always wins over live state.
    expect(
      isTurnActivityExpanded(
        "completed_collapsed",
        "t1",
        { t1: true },
        { t1: false },
      ),
    ).toBe(false);
    expect(
      isTurnActivityExpanded(
        "completed_collapsed",
        "t1",
        { t1: false },
        { t1: true },
      ),
    ).toBe(true);
  });
});

describe("shouldRevealActivityForTranscriptJump", () => {
  it("reveals activity when matchedText only appears in pre_answer_prose", () => {
    const turn = {
      user_prompt: { text: "Inspect the server startup path" },
      pre_answer_prose: ["Checking `cobalt_quantum_telemetry` before serving."],
      final_answer_markdown: "Startup runs config::load() first.",
    };

    expect(
      shouldRevealActivityForTranscriptJump(turn, "cobalt_quantum_telemetry"),
    ).toBe(true);
    expect(
      shouldRevealActivityForTranscriptJump(
        turn,
        "checking cobalt_quantum_telemetry before",
      ),
    ).toBe(true);
  });

  it("does not reveal activity when matchedText is empty or already visible in prompt/answer", () => {
    const turn = {
      user_prompt: { text: "Inspect startup config" },
      pre_answer_prose: ["Checking startup config files."],
      final_answer_markdown: "Startup config is valid.",
    };

    expect(shouldRevealActivityForTranscriptJump(turn, "")).toBe(false);
    expect(shouldRevealActivityForTranscriptJump(turn, "   ")).toBe(false);
    expect(shouldRevealActivityForTranscriptJump(turn, "startup config")).toBe(
      false,
    );
    expect(shouldRevealActivityForTranscriptJump(turn, "is valid")).toBe(false);
  });

  it("evaluates visible matches within the selected role for global search hits", () => {
    const turn = {
      user_prompt: { text: "Check shared_needle_token in the worker" },
      pre_answer_prose: [
        "Tracing shared_needle_token inside collapsed assistant prose.",
      ],
      final_answer_markdown: "Worker queue is healthy.",
    };

    // Without role, user_prompt suppresses reveal for backwards compatibility.
    expect(
      shouldRevealActivityForTranscriptJump(turn, "shared_needle_token"),
    ).toBe(false);

    // Assistant hit whose match is only in collapsed prose MUST reveal activity
    // even though the user prompt also contains the matched text.
    expect(
      shouldRevealActivityForTranscriptJump(
        turn,
        "shared_needle_token",
        "assistant",
      ),
    ).toBe(true);

    // User hit never needs to reveal collapsed assistant activity.
    expect(
      shouldRevealActivityForTranscriptJump(
        turn,
        "shared_needle_token",
        "user",
      ),
    ).toBe(false);

    // Assistant hit already visible in final_answer_markdown does not reveal activity.
    const visibleAssistantTurn = {
      ...turn,
      final_answer_markdown: "Confirmed shared_needle_token is healthy.",
    };
    expect(
      shouldRevealActivityForTranscriptJump(
        visibleAssistantTurn,
        "shared_needle_token",
        "assistant",
      ),
    ).toBe(false);
  });
});

describe("turn activity disclosure reconciliation", () => {
  it("disables toggle and ignores clicks for empty in_progress turns", () => {
    const input = {
      state: "in_progress" as const,
      hasActivityContent: false,
      storedExpanded: true,
      findRevealed: false,
      findDismissed: false,
      searchJumpRevealed: false,
    };

    expect(canToggleTurnActivity(input.state, input.hasActivityContent)).toBe(
      false,
    );
    expect(isTurnActivityVisible(input)).toBe(false);
    expect(computeTurnActivityToggle(input)).toBeNull();
  });

  it("disables toggle and ignores clicks for tool-free completed turns", () => {
    const input = {
      state: "completed_collapsed" as const,
      hasActivityContent: false,
      storedExpanded: true,
      findRevealed: false,
      findDismissed: false,
      searchJumpRevealed: false,
    };

    expect(canToggleTurnActivity(input.state, input.hasActivityContent)).toBe(
      false,
    );
    expect(isTurnActivityVisible(input)).toBe(false);
    expect(computeTurnActivityToggle(input)).toBeNull();
  });

  it("collapses a Find-forced expanded completed turn without persisting expansion", () => {
    const input = {
      state: "completed_collapsed" as const,
      hasActivityContent: true,
      storedExpanded: false,
      findRevealed: true,
      findDismissed: false,
      searchJumpRevealed: false,
    };

    expect(isTurnActivityVisible(input)).toBe(true);
    expect(computeTurnActivityToggle(input)).toEqual({
      nextStoredExpanded: false,
      dismissFindReveal: true,
      clearSearchJumpReveal: false,
    });

    const afterDismiss = { ...input, findDismissed: true };
    expect(isTurnActivityVisible(afterDismiss)).toBe(false);
    expect(computeTurnActivityToggle(afterDismiss)).toEqual({
      nextStoredExpanded: true,
      dismissFindReveal: false,
      clearSearchJumpReveal: false,
    });
  });

  it("collapses a search-jump-revealed completed turn without persisting expansion", () => {
    const input = {
      state: "completed_collapsed" as const,
      hasActivityContent: true,
      storedExpanded: false,
      findRevealed: false,
      findDismissed: false,
      searchJumpRevealed: true,
    };

    expect(isTurnActivityVisible(input)).toBe(true);
    expect(computeTurnActivityToggle(input)).toEqual({
      nextStoredExpanded: false,
      dismissFindReveal: false,
      clearSearchJumpReveal: true,
    });
  });
});

describe("resolveTranscriptJumpTarget", () => {
  it("restricts prompt-less snippet matching to the hit role when older history is unloaded", () => {
    const newerUserTurn = {
      turnIndex: 0,
      turn: {
        turn_id: "t51",
        prompt_id: "p51",
        user_prompt: { text: "Investigate shared_timeout_token behavior" },
        pre_answer_prose: [],
        final_answer_markdown: "Done.",
      },
    };

    // Assistant hit in an unloaded older turn must NOT match a newer user prompt
    // containing the same text, so pagination continues to load older history.
    expect(
      resolveTranscriptJumpTarget(
        [newerUserTurn],
        {
          turnIndex: 2,
          role: "assistant",
          matchedText: "shared_timeout_token",
        },
        true,
      ),
    ).toBeUndefined();

    // Conversely, a user hit must NOT match an assistant answer/prose with the same text.
    const newerAssistantTurn = {
      turnIndex: 0,
      turn: {
        turn_id: "t52",
        prompt_id: "p52",
        user_prompt: { text: "Status?" },
        pre_answer_prose: ["Checking shared_timeout_token in worker."],
        final_answer_markdown: "shared_timeout_token is fixed.",
      },
    };
    expect(
      resolveTranscriptJumpTarget(
        [newerAssistantTurn],
        {
          turnIndex: 1,
          role: "user",
          matchedText: "shared_timeout_token",
        },
        true,
      ),
    ).toBeUndefined();
  });

  it("uses stable absolute turn_index to disambiguate repeated role matches across turns", () => {
    const loadedWindow = [
      {
        turnIndex: 50,
        turn: {
          turn_id: "t51",
          turn_index: 50,
          prompt_id: "p51",
          user_prompt: { text: "Retry?" },
          pre_answer_prose: ["Retrying shared_retry_phrase in turn 51."],
          final_answer_markdown: "Handled shared_retry_phrase.",
        },
      },
    ];

    // Target is assistant hit at logical turn_index 10, which is not yet loaded:
    // must NOT falsely resolve to turn 51 even though role and snippet both match.
    expect(
      resolveTranscriptJumpTarget(
        loadedWindow,
        {
          turnIndex: 10,
          role: "assistant",
          matchedText: "shared_retry_phrase",
        },
        true,
      ),
    ).toBeUndefined();

    // Once older history containing turn_index 10 is loaded, it resolves to turn 11 (index 10).
    const olderTurn = {
      turnIndex: 10,
      turn: {
        turn_id: "t11",
        turn_index: 10,
        prompt_id: "p11",
        user_prompt: { text: "Earlier prompt" },
        pre_answer_prose: ["Collapsed shared_retry_phrase in turn 11."],
        final_answer_markdown: "Finished.",
      },
    };
    const resolved = resolveTranscriptJumpTarget(
      [olderTurn, ...loadedWindow],
      {
        turnIndex: 10,
        role: "assistant",
        matchedText: "shared_retry_phrase",
      },
      true,
    );
    expect(resolved?.turn.turn_id).toBe("t11");
  });

  it("rejects evicted logical indices when retained history is exhausted instead of jumping to an unrelated turn", () => {
    // Turns 0..49 were evicted; turns 50 and 51 are all that remain retained (hasOlderHistory = false).
    const retainedEntries = [
      {
        turnIndex: 50,
        turn: {
          turn_id: "t51",
          turn_index: 50,
          prompt_id: "p51",
          user_prompt: { text: "Check repeated_token" },
          pre_answer_prose: [],
          final_answer_markdown: "Found repeated_token in turn 51.",
        },
      },
      {
        turnIndex: 51,
        turn: {
          turn_id: "t52",
          turn_index: 51,
          prompt_id: "p52",
          user_prompt: { text: "Next" },
          pre_answer_prose: [],
          final_answer_markdown: "Done.",
        },
      },
    ];

    // Promptless hit targeting evicted logical turn_index 2 must NOT fall back to turn 51
    // even though hasOlderHistory is false and both role + snippet match.
    expect(
      resolveTranscriptJumpTarget(
        retainedEntries,
        {
          turnIndex: 2,
          role: "assistant",
          matchedText: "repeated_token",
        },
        false,
      ),
    ).toBeUndefined();
  });

  it("rejects incompatible role or snippet matches on authoritative turn_index instead of falling back", () => {
    const retainedEntries = [
      {
        turnIndex: 10,
        turn: {
          turn_id: "t11",
          turn_index: 10,
          prompt_id: "p11",
          user_prompt: { text: "User mentions shared_phrase" },
          pre_answer_prose: [],
          final_answer_markdown: "Unrelated answer.",
        },
      },
      {
        turnIndex: 11,
        turn: {
          turn_id: "t12",
          turn_index: 11,
          prompt_id: "p12",
          user_prompt: { text: "Follow up" },
          pre_answer_prose: [],
          final_answer_markdown: "Assistant mentions shared_phrase.",
        },
      },
    ];

    // Hit targets turn_index 10 with role="assistant" and "shared_phrase":
    // turn 10 only has "shared_phrase" in user_prompt (incompatible role), and turn 11 is a different index.
    // Must return undefined rather than falling back to turn 10 (byIndex) or turn 11.
    expect(
      resolveTranscriptJumpTarget(
        retainedEntries,
        {
          turnIndex: 10,
          role: "assistant",
          matchedText: "shared_phrase",
        },
        false,
      ),
    ).toBeUndefined();
  });
});

describe("createJumpHistoryProgressTracker", () => {
  it("allows bounded stale-cursor recovery when refresh advances to a new cursor", () => {
    const tracker = createJumpHistoryProgressTracker(10, 2);
    const snap1 = tracker.beginPage("w:1:4", []);
    expect(snap1).not.toBeNull();
    // Stale cursor refresh produced a new unvisited cursor "w:2:2": progress continues.
    expect(tracker.completePage(snap1!, "w:2:2", true, [], "stale")).toBe(true);

    const snap2 = tracker.beginPage("w:2:2", []);
    expect(snap2).not.toBeNull();
    expect(tracker.completePage(snap2!, "w:2:0", true, [], "loaded")).toBe(
      true,
    );
  });

  it("stops stale-cursor recovery when cursor does not change, repeats, or exceeds retry cap", () => {
    // 1. Unchanged cursor terminates immediately.
    const unchanged = createJumpHistoryProgressTracker(10, 3);
    const uSnap = unchanged.beginPage("w:1:4", []);
    expect(unchanged.completePage(uSnap!, "w:1:4", true, [], "stale")).toBe(
      false,
    );

    // 2. Repeated cursor terminates immediately.
    const cyclic = createJumpHistoryProgressTracker(10, 3);
    const c1 = cyclic.beginPage("w:1:4", []);
    expect(cyclic.completePage(c1!, "w:2:2", true, [], "stale")).toBe(true);
    const c2 = cyclic.beginPage("w:2:2", []);
    expect(cyclic.completePage(c2!, "w:1:4", true, [], "stale")).toBe(false);

    // 3. Exceeding maxStaleRetries terminates even with fresh tokens.
    const capped = createJumpHistoryProgressTracker(10, 2);
    const r1 = capped.beginPage("w:1:4", []);
    expect(capped.completePage(r1!, "w:2:4", true, [], "stale")).toBe(true);
    const r2 = capped.beginPage("w:2:4", []);
    expect(capped.completePage(r2!, "w:3:4", true, [], "stale")).toBe(true);
    const r3 = capped.beginPage("w:3:4", []);
    expect(capped.completePage(r3!, "w:4:4", true, [], "stale")).toBe(false);
  });
});

describe("global search passage selection", () => {
  const turn = {
    user_prompt: { text: "shared token and prompt only" },
    pre_answer_prose: ["shared token and **working** now"],
    final_answer_markdown: "final **result** here",
  };
  it.each([
    ["user", "shared token", "prompt"],
    ["assistant", "shared token", "activity"],
    ["assistant", "working now", "activity"],
    ["assistant", "FINAL RESULT", "answer"],
    [undefined, "prompt only", "prompt"],
    [undefined, "shared token", "prompt"],
    ["assistant", "   ", null],
  ])("routes %s match %s to %s", (role, text, section) => {
    expect(transcriptJumpSection(turn, text!, role ?? undefined)).toBe(section);
  });
  it("prefers visible final prose to an identical activity match", () => {
    expect(
      transcriptJumpSection(
        { ...turn, final_answer_markdown: "shared token" },
        "shared token",
        "assistant",
      ),
    ).toBe("answer");
  });
});

describe("formatUnknownWireSummary", () => {
  it("names stream and wire type for unknown variants", () => {
    expect(
      formatUnknownWireSummary({
        stream: "daemon_event",
        reason: "unknown_variant",
        wire_type: "future_telemetry_ping_v2",
        unhandled_field_paths: [],
      }),
    ).toBe("Unknown daemon event message: future_telemetry_ping_v2");
  });

  it("names stream, wire type, and unhandled field paths with truncation", () => {
    expect(
      formatUnknownWireSummary({
        stream: "sync",
        reason: "unhandled_fields",
        wire_type: "turn_started",
        unhandled_field_paths: ["payload.priority"],
      }),
    ).toBe("Unhandled sync field on turn_started: payload.priority");

    expect(
      formatUnknownWireSummary({
        stream: "history",
        reason: "unhandled_fields",
        wire_type: "tool_result",
        unhandled_field_paths: ["meta.cost", "meta.cache_hit", "meta.tier"],
      }),
    ).toBe(
      "Unhandled history fields on tool_result: meta.cost, meta.cache_hit (+1 more)",
    );
  });

  it("formats decode errors and handles missing optional fields gracefully", () => {
    expect(
      formatUnknownWireSummary({
        stream: "http_response",
        reason: "decode_error",
        wire_type: "session_list",
        unhandled_field_paths: [],
      }),
    ).toBe("Failed to decode HTTP response message (session_list)");

    expect(
      formatUnknownWireSummary({
        reason: "unknown_variant",
      }),
    ).toBe("Unknown wire message variant");
  });
});

describe("formatUnknownWireValue", () => {
  it("parses valid JSON raw_json so pretty-printing renders structured JSON", () => {
    const item = {
      kind: "unknown_wire" as const,
      diagnostic: {
        id: "diag-1",
        stream: "sync" as const,
        reason: "unhandled_fields" as const,
        wire_type: "turn_started",
        unhandled_field_paths: ["payload.priority"],
        raw_json: '{"type":"turn_started","payload":{"priority":"high"}}',
      },
    };
    const formatted = formatUnknownWireValue(item);
    expect(formatted.diagnostic.raw_json).toEqual({
      type: "turn_started",
      payload: { priority: "high" },
    });
    const rendered = JSON.stringify(formatted, null, 2);
    expect(rendered).toContain('"priority": "high"');
    expect(rendered).not.toContain('\\"priority\\"');
  });

  it("falls back to the original string when raw_json is not valid JSON", () => {
    const item = {
      kind: "unknown_wire" as const,
      diagnostic: {
        id: "diag-2",
        stream: "http_response" as const,
        reason: "decode_error" as const,
        wire_type: null,
        unhandled_field_paths: [],
        raw_json: "{not valid json",
      },
    };
    const formatted = formatUnknownWireValue(item);
    expect(formatted.diagnostic.raw_json).toBe("{not valid json");
  });
});

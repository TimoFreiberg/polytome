import { describe, expect, it } from "vitest";
import type { DeterministicActivityGroup } from "./bridge-contract";
import {
  canToggleTurnActivity,
  computeTurnActivityToggle,
  countTurnActivitySteps,
  formatCompletedTurnSummary,
  formatStepCountLabel,
  isTurnActivityExpanded,
  isTurnActivityVisible,
  shouldRevealActivityForTranscriptJump,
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

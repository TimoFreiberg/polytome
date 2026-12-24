import { describe, expect, it } from "vitest";
import type { DeterministicActivityGroup } from "./bridge-contract";
import {
  countTurnActivitySteps,
  formatCompletedTurnSummary,
  formatStepCountLabel,
  isTurnActivityExpanded,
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

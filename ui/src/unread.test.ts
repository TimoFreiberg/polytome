import { describe, expect, it } from "vitest";
import type { SessionActivitySummary } from "./bridge-contract";
import { mergeReadState, readFields, shouldRead } from "./unread";

const focused = {
  id: "a",
  unread: true,
  manual: false,
  focused: true,
  revision: 3,
};
describe("read decisions", () => {
  it("only acknowledges a new outcome in a focused view or a real visit", () => {
    expect(shouldRead(undefined, focused, false)).toBe(false);
    expect(shouldRead(focused, { ...focused }, false)).toBe(false);
    expect(shouldRead(focused, { ...focused, revision: 4 }, false)).toBe(true);
    expect(shouldRead(focused, { ...focused, focused: false }, true)).toBe(
      false,
    );
    expect(shouldRead({ ...focused, focused: false }, focused, false)).toBe(
      true,
    );
    const manual = { ...focused, manual: true };
    expect(shouldRead({ ...manual, focused: false }, manual, false)).toBe(
      false,
    );
    expect(shouldRead(focused, manual, false)).toBe(false);
    expect(shouldRead({ ...focused, id: "b" }, manual, true)).toBe(true);
  });

  it("merges unrelated activity without regressing a decision or resurrecting a badge", () => {
    const before = {
      read_revision: 1,
      read_state: "manual",
      active_job_count: 2,
    } as SessionActivitySummary;
    const after = {
      ...before,
      read_revision: 2,
      read_state: "read" as const,
      active_job_count: 0,
    };
    const merged = mergeReadState(before, after);
    expect(merged.active_job_count).toBe(2);
    expect(readFields(merged).unread).toBe(false);
    const failed = { ...after, read_revision: 3, read_state: "error" as const };
    expect(readFields(mergeReadState(after, failed))).toMatchObject({
      unread: true,
      unreadError: true,
    });
    expect(readFields(mergeReadState(failed, before)).manualUnread).toBe(false);
  });
});

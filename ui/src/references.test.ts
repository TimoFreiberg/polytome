import { describe, expect, it } from "vitest";
import type { VcsDiffDocument } from "./bridge-contract";
import {
  addReference,
  clearSessionReferences,
  diffComparisonScopeKey,
  getSessionReferences,
  reanchorDiffReferences,
} from "./references";

function makeDoc(overrides: Partial<VcsDiffDocument>): VcsDiffDocument {
  return {
    spec_label: "@",
    live_tree: "working_copy",
    live_side: "new",
    resolved_from_commit: "base-1",
    resolved_to_commit: "head-1",
    files: [
      {
        path: "src/app.ts",
        status: "modified",
        mode_changed: false,
        additions: 2,
        deletions: 0,
        hunks: [
          {
            header: "@@ -1,2 +1,4 @@",
            lines: [
              { kind: "context", old_line: 1, new_line: 1, text: "const a = 1;" },
              { kind: "add", old_line: null, new_line: 2, text: "const target = 42;" },
              { kind: "add", old_line: null, new_line: 3, text: "export { target };" },
            ],
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe("reanchorDiffReferences comparison scoping (M12)", () => {
  it("does not mark references stale or rewrite origin commits when viewing an unrelated comparison", () => {
    const sessionKey = `test-m12-unrelated-${Math.random()}`;
    clearSessionReferences(sessionKey);

    const added = addReference(sessionKey, {
      source: "diff",
      title: "src/app.ts (L2 · @)",
      text: "const target = 42;",
      note: "Check this constant",
      pane: "diff",
      anchor: "@ · src/app.ts L2",
      diff: {
        filePath: "src/app.ts",
        side: "new",
        startLine: 2,
        endLine: 2,
        revLabel: "@",
        comparisonScope: diffComparisonScopeKey({ kind: "working_copy" }),
        workspace: null,
        resolvedFromCommit: "base-1",
        resolvedToCommit: "head-1",
        quote: "const target = 42;",
        beforeText: "const a = 1;",
        afterText: "export { target };",
      },
    });

    // User opens a completely different commit tab that doesn't even contain src/app.ts.
    const unrelatedCommitDoc = makeDoc({
      spec_label: "abc1234",
      live_tree: null,
      live_side: null,
      resolved_from_commit: "old-parent",
      resolved_to_commit: "abc1234full",
      files: [
        {
          path: "README.md",
          status: "modified",
          mode_changed: false,
          additions: 1,
          deletions: 0,
          hunks: [
            {
              header: "@@ -1,1 +1,2 @@",
              lines: [
                { kind: "add", old_line: null, new_line: 2, text: "unrelated" },
              ],
            },
          ],
        },
      ],
    });

    reanchorDiffReferences(
      sessionKey,
      unrelatedCommitDoc,
      null,
      undefined,
      diffComparisonScopeKey({ kind: "revision", rev: "abc1234" }),
    );

    const after = getSessionReferences(sessionKey).find(
      (r) => r.uid === added.uid,
    );
    expect(after).toBeDefined();
    expect(after?.stale).toBeFalsy();
    expect(after?.diff?.revLabel).toBe("@");
    expect(after?.diff?.resolvedFromCommit).toBe("base-1");
    expect(after?.diff?.resolvedToCommit).toBe("head-1");
    expect(after?.diff?.startLine).toBe(2);

    clearSessionReferences(sessionKey);
  });

  it("reanchors references when refreshing the same logical comparison scope", () => {
    const sessionKey = `test-m12-same-${Math.random()}`;
    clearSessionReferences(sessionKey);

    const added = addReference(sessionKey, {
      source: "diff",
      title: "src/app.ts (L2 · @)",
      text: "const target = 42;",
      note: "Check this constant",
      pane: "diff",
      anchor: "@ · src/app.ts L2",
      diff: {
        filePath: "src/app.ts",
        side: "new",
        startLine: 2,
        endLine: 2,
        revLabel: "@",
        comparisonScope: diffComparisonScopeKey({ kind: "working_copy" }),
        workspace: null,
        resolvedFromCommit: "base-1",
        resolvedToCommit: "head-1",
        quote: "const target = 42;",
        beforeText: "const a = 1;",
        afterText: "export { target };",
      },
    });

    // Working copy refreshes with a new line inserted above `const target = 42;`.
    const refreshedWorkingCopy = makeDoc({
      spec_label: "@",
      live_tree: "working_copy",
      live_side: "new",
      resolved_from_commit: "base-1",
      resolved_to_commit: "head-2",
      files: [
        {
          path: "src/app.ts",
          status: "modified",
          mode_changed: false,
          additions: 3,
          deletions: 0,
          hunks: [
            {
              header: "@@ -1,2 +1,5 @@",
              lines: [
                { kind: "context", old_line: 1, new_line: 1, text: "const a = 1;" },
                { kind: "add", old_line: null, new_line: 2, text: "const inserted = 0;" },
                { kind: "add", old_line: null, new_line: 3, text: "const target = 42;" },
                { kind: "add", old_line: null, new_line: 4, text: "export { target };" },
              ],
            },
          ],
        },
      ],
    });

    reanchorDiffReferences(
      sessionKey,
      refreshedWorkingCopy,
      null,
      undefined,
      diffComparisonScopeKey({ kind: "working_copy" }),
    );

    const after = getSessionReferences(sessionKey).find(
      (r) => r.uid === added.uid,
    );
    expect(after?.stale).toBe(false);
    expect(after?.diff?.startLine).toBe(3);
    expect(after?.diff?.endLine).toBe(3);
    expect(after?.diff?.resolvedToCommit).toBe("head-2");

    clearSessionReferences(sessionKey);
  });

  it("preserves immutable origin commits when a non-live rev label resolves to different commits", () => {
    const sessionKey = `test-m12-immutable-${Math.random()}`;
    clearSessionReferences(sessionKey);

    const added = addReference(sessionKey, {
      source: "diff",
      title: "src/app.ts (L2 · HEAD)",
      text: "const target = 42;",
      note: "Pinned HEAD note",
      pane: "diff",
      anchor: "HEAD · src/app.ts L2",
      diff: {
        filePath: "src/app.ts",
        side: "new",
        startLine: 2,
        endLine: 2,
        revLabel: "HEAD",
        comparisonScope: diffComparisonScopeKey({ kind: "revision", rev: "HEAD" }),
        workspace: null,
        resolvedFromCommit: "parent-a",
        resolvedToCommit: "commit-a",
        quote: "const target = 42;",
      },
    });

    const movedHeadDoc = makeDoc({
      spec_label: "HEAD",
      live_tree: null,
      live_side: null,
      resolved_from_commit: "parent-b",
      resolved_to_commit: "commit-b",
      files: [],
    });

    reanchorDiffReferences(
      sessionKey,
      movedHeadDoc,
      null,
      undefined,
      diffComparisonScopeKey({ kind: "revision", rev: "HEAD" }),
    );

    const after = getSessionReferences(sessionKey).find(
      (r) => r.uid === added.uid,
    );
    expect(after?.stale).toBeFalsy();
    expect(after?.diff?.resolvedFromCommit).toBe("parent-a");
    expect(after?.diff?.resolvedToCommit).toBe("commit-a");

    clearSessionReferences(sessionKey);
  });
});

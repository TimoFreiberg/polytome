import { describe, expect, it } from "vitest";
import type { VcsDiffDocument } from "./bridge-contract";
import {
  addReference,
  buildTerminalReferenceTitle,
  clearSessionReferences,
  diffComparisonScopeKey,
  getSessionReferences,
  reanchorDiffReferences,
  serializeReference,
  syncSessionReferencesFromDraft,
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

describe("terminal selection references (#12)", () => {
  it("stores an immutable terminal snapshot and serializes quoted selection + note", () => {
    const sessionKey = `test-term-ref-${Math.random()}`;
    clearSessionReferences(sessionKey);

    const anchor = {
      sessionKey,
      terminalId: "term-42",
      cwd: "/repo/app",
      label: "app",
    };
    const title = buildTerminalReferenceTitle({
      label: anchor.label,
      cwd: anchor.cwd,
    });
    expect(title).toBe("Terminal · app");

    const added = addReference(sessionKey, {
      source: "terminal",
      title,
      text: "error[E0308]: mismatched types\n  --> src/main.rs:12:5",
      note: "Fix return type",
      pane: "terminal",
      anchor: anchor.cwd,
      terminal: anchor,
    });

    // Mutating the caller's anchor object must not mutate the stored immutable snapshot.
    anchor.terminalId = "mutated";
    anchor.cwd = "/mutated";

    const stored = getSessionReferences(sessionKey).find(
      (r) => r.uid === added.uid,
    );
    expect(stored).toBeDefined();
    expect(stored?.source).toBe("terminal");
    expect(stored?.terminal).toEqual({
      sessionKey,
      terminalId: "term-42",
      cwd: "/repo/app",
      label: "app",
    });

    expect(serializeReference(stored!)).toBe(
      "[Terminal · app]\n> error[E0308]: mismatched types\n>   --> src/main.rs:12:5\nFix return type\n",
    );

    clearSessionReferences(sessionKey);
  });

  it("preserves terminal source and anchor through draft sync normalization", () => {
    const sessionKey = `test-term-sync-${Math.random()}`;
    clearSessionReferences(sessionKey);

    syncSessionReferencesFromDraft(sessionKey, [
      {
        uid: "term-ref-1",
        source: "terminal",
        title: "Terminal · repo",
        text: "FAIL tests/foo.test.ts",
        note: "",
        pane: "terminal",
        terminal: {
          sessionKey,
          terminalId: "term-99",
          cwd: "/tmp/repo",
          label: "repo",
        },
      },
    ]);

    const refs = getSessionReferences(sessionKey);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.source).toBe("terminal");
    expect(refs[0]?.terminal?.terminalId).toBe("term-99");
    expect(refs[0]?.terminal?.cwd).toBe("/tmp/repo");

    clearSessionReferences(sessionKey);
  });

  it("rejects terminal references without a structured TerminalAnchor", () => {
    const sessionKey = `test-term-invalid-${Math.random()}`;
    clearSessionReferences(sessionKey);

    expect(() =>
      addReference(sessionKey, {
        source: "terminal",
        title: "Terminal",
        text: "oops",
        note: "",
        pane: "terminal",
        terminal: undefined as unknown as {
          sessionKey: string;
          terminalId: string | null;
          cwd: string;
          label: string;
        },
      }),
    ).toThrow(/TerminalAnchor/);

    clearSessionReferences(sessionKey);
  });

  it("drops references missing a canonical source or required structured anchor on draft sync", () => {
    const sessionKey = `test-canonical-sync-${Math.random()}`;
    clearSessionReferences(sessionKey);

    syncSessionReferencesFromDraft(sessionKey, [
      {
        uid: "missing-source",
        title: "Old item",
        text: "legacy text",
        pane: "file:src/app.ts",
      },
      {
        uid: "diff-without-anchor",
        source: "diff",
        title: "Broken diff",
        text: "code",
        pane: "diff",
      },
      {
        uid: "valid-transcript",
        source: "transcript",
        title: "Turn 1",
        text: "quoted",
        note: "",
        pane: "chat",
      },
    ]);

    const refs = getSessionReferences(sessionKey);
    expect(refs.map((r) => r.uid)).toEqual(["valid-transcript"]);

    clearSessionReferences(sessionKey);
  });
});

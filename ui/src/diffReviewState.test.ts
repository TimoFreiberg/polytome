import { describe, expect, it } from "vitest";
import type { VcsDiffDocument } from "./bridge-contract";
import {
  computeDiffFileFingerprint,
  diffReviewStateKey,
  findDiffTreeAncestorDirIds,
  flattenVisibleDiffTree,
  nextDiffTreeAction,
  reconcileDiffReviewState,
  type DiffTreeNode,
} from "./diffHelpers";

type TestFile = VcsDiffDocument["files"][number];

function makeFile(
  path: string,
  text: string,
  overrides: Partial<TestFile> = {},
): TestFile {
  return {
    path,
    status: "modified",
    mode_changed: false,
    additions: 1,
    deletions: 0,
    hunks: [
      {
        header: "@@ -1,1 +1,2 @@",
        lines: [
          { kind: "context", old_line: 1, new_line: 1, text: "const a = 1;" },
          { kind: "add", old_line: null, new_line: 2, text },
        ],
      },
    ],
    ...overrides,
  };
}

function makeDoc(files: TestFile[], specLabel = "@"): VcsDiffDocument {
  return {
    spec_label: specLabel,
    files,
  };
}

describe("diffReviewState (#2): keying, fingerprinting, and reconciliation", () => {
  it("normalizes comparison keys across session, workspace, and spec", () => {
    expect(
      diffReviewStateKey("local:s1", null, { kind: "working_copy" }),
    ).toBe("local:s1\0\0working_copy");
    expect(
      diffReviewStateKey("local:s1", "ws-a", {
        kind: "revision",
        rev: "  abc123  ",
      }),
    ).toBe(
      diffReviewStateKey("local:s1", "ws-a", {
        kind: "revision",
        rev: "abc123",
      }),
    );
    expect(
      diffReviewStateKey("local:s1", null, {
        kind: "range",
        from: " @- ",
        to: " @ ",
      }),
    ).toBe(
      diffReviewStateKey("local:s1", null, {
        kind: "range",
        from: "@-",
        to: "@",
      }),
    );
    expect(
      diffReviewStateKey("local:s1", "ws-a", { kind: "working_copy" }),
    ).not.toBe(
      diffReviewStateKey("local:s1", "ws-b", { kind: "working_copy" }),
    );
  });

  it("changes file fingerprint when diff content changes and stays stable when identical", () => {
    const f1 = makeFile("src/a.ts", "const b = 2;");
    const f1Copy = makeFile("src/a.ts", "const b = 2;");
    const f1Changed = makeFile("src/a.ts", "const b = 3;");
    const f1Mode = makeFile("src/a.ts", "const b = 2;", { mode_changed: true });

    expect(computeDiffFileFingerprint(f1)).toBe(
      computeDiffFileFingerprint(f1Copy),
    );
    expect(computeDiffFileFingerprint(f1)).not.toBe(
      computeDiffFileFingerprint(f1Changed),
    );
    expect(computeDiffFileFingerprint(f1)).not.toBe(
      computeDiffFileFingerprint(f1Mode),
    );
  });

  it("initializes fresh docs with auto-collapsed lockfiles and default state", () => {
    const doc = makeDoc([
      makeFile("src/a.ts", "const b = 2;"),
      makeFile("pnpm-lock.yaml", "lock: 1"),
    ]);
    const res = reconcileDiffReviewState(
      doc,
      undefined,
      (p) => p.endsWith("pnpm-lock.yaml"),
      50,
    );
    expect(res.viewedFiles.size).toBe(0);
    expect([...res.collapsedFiles]).toEqual(["pnpm-lock.yaml"]);
    expect(res.activeFilePath).toBeNull();
    expect(res.activeHunkIndex).toBe(-1);
    expect(res.visibleFileLimit).toBe(50);
  });

  it("restores saved review progress when returning to a comparison", () => {
    const fA = makeFile("src/a.ts", "const a2 = 2;");
    const fB = makeFile("src/b.ts", "const b2 = 2;");
    const doc = makeDoc([fA, fB]);
    const fpA = computeDiffFileFingerprint(fA);
    const fpB = computeDiffFileFingerprint(fB);

    const saved = {
      viewedFiles: { "src/a.ts": fpA },
      collapsedFiles: ["src/a.ts"],
      knownFilePaths: ["src/a.ts", "src/b.ts"],
      fileFingerprints: { "src/a.ts": fpA, "src/b.ts": fpB },
      activeFilePath: "src/b.ts",
      activeHunkIndex: 1,
      expandedGaps: {
        "src/b.ts:0": { lines: [], loading: false, error: null },
      },
      visibleFileLimit: 100,
    };

    const res = reconcileDiffReviewState(doc, saved, () => false, 50);
    expect(res.viewedFiles.has("src/a.ts")).toBe(true);
    expect(res.collapsedFiles.has("src/a.ts")).toBe(true);
    expect(res.activeFilePath).toBe("src/b.ts");
    expect(res.activeHunkIndex).toBe(1);
    expect(Object.keys(res.expandedGaps)).toEqual(["src/b.ts:0"]);
    expect(res.visibleFileLimit).toBe(100);
    expect(res.invalidatedViewedPaths).toEqual([]);
  });

  it("on refresh preserves viewed for unchanged files and invalidates only changed files", () => {
    const fA = makeFile("src/a.ts", "const a2 = 2;");
    const fB = makeFile("src/b.ts", "const b2 = 2;");
    const fpA = computeDiffFileFingerprint(fA);
    const fpB = computeDiffFileFingerprint(fB);

    const saved = {
      viewedFiles: { "src/a.ts": fpA, "src/b.ts": fpB },
      collapsedFiles: ["src/a.ts", "src/b.ts"],
      knownFilePaths: ["src/a.ts", "src/b.ts"],
      fileFingerprints: { "src/a.ts": fpA, "src/b.ts": fpB },
      activeFilePath: "src/a.ts",
      activeHunkIndex: 0,
      expandedGaps: {
        "src/a.ts:0": { lines: [], loading: false, error: null },
        "src/b.ts:0": { lines: [], loading: false, error: null },
      },
      visibleFileLimit: 50,
    };

    // Refresh: src/a.ts unchanged, src/b.ts changed, new lockfile added.
    const refreshedDoc = makeDoc([
      makeFile("src/a.ts", "const a2 = 2;"),
      makeFile("src/b.ts", "const b2 = 999;"),
      makeFile("Cargo.lock", "v = 2"),
    ]);

    const res = reconcileDiffReviewState(
      refreshedDoc,
      saved,
      (p) => p.endsWith(".lock"),
      50,
    );

    expect(res.viewedFiles.has("src/a.ts")).toBe(true);
    expect(res.viewedFiles.has("src/b.ts")).toBe(false);
    expect(res.invalidatedViewedPaths).toEqual(["src/b.ts"]);
    // src/a.ts stays collapsed, src/b.ts uncollapses for re-review, new lockfile auto-collapses.
    expect(res.collapsedFiles.has("src/a.ts")).toBe(true);
    expect(res.collapsedFiles.has("src/b.ts")).toBe(false);
    expect(res.collapsedFiles.has("Cargo.lock")).toBe(true);
    // Unchanged file keeps expanded gap; changed file's stale gap is dropped.
    expect(Object.keys(res.expandedGaps)).toEqual(["src/a.ts:0"]);
  });
});

describe("diffTree helpers (#4, #5, #6): flattening, ancestors, and keyboard nav", () => {
  const tree: DiffTreeNode<{ path: string }>[] = [
    {
      kind: "dir",
      id: "src/components",
      name: "src/components",
      fileCount: 2,
      children: [
        {
          kind: "dir",
          id: "src/components/diff",
          name: "diff",
          fileCount: 1,
          children: [
            {
              kind: "file",
              id: "src/components/diff/Viewer.tsx",
              name: "Viewer.tsx",
              file: { path: "src/components/diff/Viewer.tsx" },
            },
          ],
        },
        {
          kind: "file",
          id: "src/components/Button.tsx",
          name: "Button.tsx",
          file: { path: "src/components/Button.tsx" },
        },
      ],
    },
    {
      kind: "file",
      id: "README.md",
      name: "README.md",
      file: { path: "README.md" },
    },
  ];

  it("finds exact ancestor dir IDs including compacted directory chains", () => {
    expect(
      findDiffTreeAncestorDirIds(tree, "src/components/diff/Viewer.tsx"),
    ).toEqual(["src/components", "src/components/diff"]);
    expect(findDiffTreeAncestorDirIds(tree, "README.md")).toEqual([]);
    expect(findDiffTreeAncestorDirIds(tree, "missing.ts")).toEqual([]);
  });

  it("flattens visible rows respecting collapsed directories", () => {
    const allExpanded = flattenVisibleDiffTree(tree, new Set());
    expect(allExpanded.map((r) => r.key)).toEqual([
      "dir:src/components",
      "dir:src/components/diff",
      "file:src/components/diff/Viewer.tsx",
      "file:src/components/Button.tsx",
      "file:README.md",
    ]);

    const collapsedInner = flattenVisibleDiffTree(
      tree,
      new Set(["src/components/diff"]),
    );
    expect(collapsedInner.map((r) => r.key)).toEqual([
      "dir:src/components",
      "dir:src/components/diff",
      "file:src/components/Button.tsx",
      "file:README.md",
    ]);
  });

  it("computes roving keyboard tree navigation actions", () => {
    const expandedRows = flattenVisibleDiffTree(tree, new Set());

    // ArrowDown / ArrowUp / Home / End
    expect(
      nextDiffTreeAction(expandedRows, "dir:src/components", "ArrowDown"),
    ).toEqual({ kind: "focus", key: "dir:src/components/diff" });
    expect(
      nextDiffTreeAction(expandedRows, "dir:src/components/diff", "ArrowUp"),
    ).toEqual({ kind: "focus", key: "dir:src/components" });
    expect(
      nextDiffTreeAction(expandedRows, "file:README.md", "Home"),
    ).toEqual({ kind: "focus", key: "dir:src/components" });
    expect(
      nextDiffTreeAction(expandedRows, "dir:src/components", "End"),
    ).toEqual({ kind: "focus", key: "file:README.md" });

    // ArrowRight on expanded dir enters first child
    expect(
      nextDiffTreeAction(expandedRows, "dir:src/components", "ArrowRight"),
    ).toEqual({ kind: "focus", key: "dir:src/components/diff" });

    // ArrowLeft on expanded dir collapses it
    expect(
      nextDiffTreeAction(expandedRows, "dir:src/components/diff", "ArrowLeft"),
    ).toEqual({ kind: "collapse", dirId: "src/components/diff" });

    // ArrowLeft on file jumps to parent dir
    expect(
      nextDiffTreeAction(
        expandedRows,
        "file:src/components/diff/Viewer.tsx",
        "ArrowLeft",
      ),
    ).toEqual({ kind: "focus", key: "dir:src/components/diff" });

    // ArrowRight on collapsed dir expands it; ArrowLeft on collapsed nested dir jumps to parent
    const collapsedRows = flattenVisibleDiffTree(
      tree,
      new Set(["src/components/diff"]),
    );
    expect(
      nextDiffTreeAction(collapsedRows, "dir:src/components/diff", "ArrowRight"),
    ).toEqual({ kind: "expand", dirId: "src/components/diff" });
    expect(
      nextDiffTreeAction(collapsedRows, "dir:src/components/diff", "ArrowLeft"),
    ).toEqual({ kind: "focus", key: "dir:src/components" });

    // Enter / Space activates current row
    expect(
      nextDiffTreeAction(expandedRows, "file:README.md", "Enter"),
    ).toEqual({
      kind: "activate",
      row: expandedRows[4],
    });
    expect(
      nextDiffTreeAction(expandedRows, "dir:src/components", " "),
    ).toEqual({
      kind: "activate",
      row: expandedRows[0],
    });
  });
});

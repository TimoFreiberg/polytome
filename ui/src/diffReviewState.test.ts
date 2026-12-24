import { describe, expect, it } from "vitest";
import type { VcsDiffDocument } from "./bridge-contract";
import {
  computeDiffFileFingerprint,
  computeDiffHunkKey,
  computeDiffSnapshotIdentity,
  diffReviewStateKey,
  findDiffTreeAncestorDirIds,
  flattenVisibleDiffTree,
  nextDiffTreeAction,
  reconcileDiffReviewState,
  resolveActiveHunkIndex,
  sanitizePersistedExpandedGaps,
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

function makeDoc(
  files: TestFile[],
  overrides: Partial<VcsDiffDocument> = {},
): VcsDiffDocument {
  return {
    spec_label: "@",
    resolved_from_commit: "from-1",
    resolved_to_commit: "to-1",
    files,
    ...overrides,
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
    const f1Truncated = makeFile("src/a.ts", "const b = 2;", {
      truncated_reason: "Diff exceeds 256 KiB",
    });

    expect(computeDiffFileFingerprint(f1)).toBe(
      computeDiffFileFingerprint(f1Copy),
    );
    expect(computeDiffFileFingerprint(f1)).not.toBe(
      computeDiffFileFingerprint(f1Changed),
    );
    expect(computeDiffFileFingerprint(f1)).not.toBe(
      computeDiffFileFingerprint(f1Mode),
    );
    expect(computeDiffFileFingerprint(f1)).not.toBe(
      computeDiffFileFingerprint(f1Truncated),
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
    expect(res.activeHunk).toBeNull();
    expect(res.visibleFileLimit).toBe(50);
  });

  it("restores saved review progress when returning to the same snapshot", () => {
    const fA = makeFile("src/a.ts", "const a2 = 2;");
    const fB = makeFile("src/b.ts", "const b2 = 2;");
    const doc = makeDoc([fA, fB]);
    const fpA = computeDiffFileFingerprint(fA);
    const fpB = computeDiffFileFingerprint(fB);
    const bHunkKey = computeDiffHunkKey(fB.hunks[0]!);
    const snapId = computeDiffSnapshotIdentity(doc);

    const saved = {
      viewedFiles: { "src/a.ts": fpA },
      collapsedFiles: ["src/a.ts"],
      knownFilePaths: ["src/a.ts", "src/b.ts"],
      fileFingerprints: { "src/a.ts": fpA, "src/b.ts": fpB },
      snapshotIdentity: snapId,
      activeFilePath: "src/b.ts",
      activeHunk: { filePath: "src/b.ts", hunkKey: bHunkKey },
      expandedGaps: {
        "src/b.ts:0": {
          lines: [{ kind: "context", old_line: 1, new_line: 1, text: "ctx" }],
          loading: false,
          error: null,
        },
      },
      visibleFileLimit: 100,
    };

    const res = reconcileDiffReviewState(doc, saved, () => false, 50);
    expect(res.viewedFiles.has("src/a.ts")).toBe(true);
    expect(res.collapsedFiles.has("src/a.ts")).toBe(true);
    expect(res.activeFilePath).toBe("src/b.ts");
    expect(res.activeHunk).toEqual({
      filePath: "src/b.ts",
      hunkKey: bHunkKey,
    });
    expect(Object.keys(res.expandedGaps)).toEqual(["src/b.ts:0"]);
    expect(res.visibleFileLimit).toBe(100);
    expect(res.invalidatedViewedPaths).toEqual([]);
  });

  it("never persists or restores transient loading/error flags on expanded gaps", () => {
    const sanitized = sanitizePersistedExpandedGaps({
      "src/a.ts:0": {
        lines: [],
        loading: true,
        error: null,
      },
      "src/a.ts:1": {
        lines: [{ kind: "context", old_line: 4, new_line: 4, text: "kept" }],
        loading: true,
        error: "transient failure",
      },
      "src/a.ts:eof": {
        lines: [],
        loading: false,
        error: null,
        hasMore: false,
        totalLines: 20,
      },
    });
    expect(Object.keys(sanitized).sort()).toEqual([
      "src/a.ts:1",
      "src/a.ts:eof",
    ]);
    expect(sanitized["src/a.ts:1"]).toEqual({
      lines: [{ kind: "context", old_line: 4, new_line: 4, text: "kept" }],
    });
    expect("loading" in sanitized["src/a.ts:1"]!).toBe(false);
    expect("error" in sanitized["src/a.ts:1"]!).toBe(false);
    expect(sanitized["src/a.ts:eof"]).toEqual({
      lines: [],
      hasMore: false,
      totalLines: 20,
    });

    const fA = makeFile("src/a.ts", "const a2 = 2;");
    const doc = makeDoc([fA]);
    const fpA = computeDiffFileFingerprint(fA);
    const res = reconcileDiffReviewState(
      doc,
      {
        viewedFiles: {},
        collapsedFiles: [],
        knownFilePaths: ["src/a.ts"],
        fileFingerprints: { "src/a.ts": fpA },
        snapshotIdentity: computeDiffSnapshotIdentity(doc),
        activeFilePath: null,
        activeHunk: null,
        expandedGaps: {
          "src/a.ts:0": { lines: [], loading: true, error: null },
          "src/a.ts:1": {
            lines: [{ kind: "context", old_line: 4, new_line: 4, text: "ok" }],
            loading: true,
            error: "network error",
          },
        },
        visibleFileLimit: 50,
      },
      () => false,
      50,
    );
    expect(Object.keys(res.expandedGaps)).toEqual(["src/a.ts:1"]);
    expect(res.expandedGaps["src/a.ts:1"]).toEqual({
      lines: [{ kind: "context", old_line: 4, new_line: 4, text: "ok" }],
    });
  });

  it("invalidates cached expanded context when VCS snapshot identity changes or is absent", () => {
    const fA = makeFile("src/a.ts", "const a2 = 2;");
    const doc1 = makeDoc([fA], {
      resolved_from_commit: "base",
      resolved_to_commit: "rev-1",
      operation_id: "op-1",
    });
    const fpA = computeDiffFileFingerprint(fA);
    const saved = {
      viewedFiles: { "src/a.ts": fpA },
      collapsedFiles: [],
      knownFilePaths: ["src/a.ts"],
      fileFingerprints: { "src/a.ts": fpA },
      snapshotIdentity: computeDiffSnapshotIdentity(doc1),
      activeFilePath: "src/a.ts",
      activeHunk: null,
      expandedGaps: {
        "src/a.ts:0": {
          lines: [{ kind: "context", old_line: 1, new_line: 1, text: "old ctx" }],
        },
      },
      visibleFileLimit: 50,
    };

    // Working-copy refresh or rebase changes operation_id / live_tree even though hunks match.
    const doc2 = makeDoc([makeFile("src/a.ts", "const a2 = 2;")], {
      resolved_from_commit: "base",
      resolved_to_commit: "rev-1",
      operation_id: "op-2",
    });
    const resChanged = reconcileDiffReviewState(doc2, saved, () => false, 50);
    expect(resChanged.expandedGaps).toEqual({});
    // Non-binary, non-truncated file stays viewed because hunks did not change.
    expect(resChanged.viewedFiles.has("src/a.ts")).toBe(true);

    // Unpinned doc with no snapshot identity also drops cached expanded gaps.
    const docUnpinned = makeDoc([makeFile("src/a.ts", "const a2 = 2;")], {
      resolved_from_commit: null,
      resolved_to_commit: null,
      operation_id: null,
      live_tree: null,
      live_side: null,
    });
    expect(computeDiffSnapshotIdentity(docUnpinned)).toBeNull();
    const resUnpinned = reconcileDiffReviewState(
      docUnpinned,
      { ...saved, snapshotIdentity: null },
      () => false,
      50,
    );
    expect(resUnpinned.expandedGaps).toEqual({});
  });

  it("conservatively invalidates viewed state for binary and truncated files when snapshot changes", () => {
    const binFile = makeFile("assets/logo.png", "", {
      is_binary: true,
      additions: 0,
      deletions: 0,
      hunks: [],
    });
    const truncFile = makeFile("src/huge.ts", "const x = 1;", {
      truncated_reason: "File diff exceeds 256 KiB",
    });
    const textFile = makeFile("src/normal.ts", "const ok = true;");

    const doc1 = makeDoc([binFile, truncFile, textFile], {
      resolved_from_commit: "base",
      resolved_to_commit: "snap-1",
    });
    const fpBin = computeDiffFileFingerprint(binFile);
    const fpTrunc = computeDiffFileFingerprint(truncFile);
    const fpText = computeDiffFileFingerprint(textFile);

    const saved = {
      viewedFiles: {
        "assets/logo.png": fpBin,
        "src/huge.ts": fpTrunc,
        "src/normal.ts": fpText,
      },
      collapsedFiles: ["assets/logo.png", "src/huge.ts", "src/normal.ts"],
      knownFilePaths: ["assets/logo.png", "src/huge.ts", "src/normal.ts"],
      fileFingerprints: {
        "assets/logo.png": fpBin,
        "src/huge.ts": fpTrunc,
        "src/normal.ts": fpText,
      },
      snapshotIdentity: computeDiffSnapshotIdentity(doc1),
      activeFilePath: null,
      activeHunk: null,
      expandedGaps: {},
      visibleFileLimit: 50,
    };

    // Same snapshot: all three stay viewed.
    const sameSnap = reconcileDiffReviewState(doc1, saved, () => false, 50);
    expect(sameSnap.viewedFiles.has("assets/logo.png")).toBe(true);
    expect(sameSnap.viewedFiles.has("src/huge.ts")).toBe(true);
    expect(sameSnap.viewedFiles.has("src/normal.ts")).toBe(true);

    // Different snapshot: binary and truncated files are invalidated; normal unchanged text file stays viewed.
    const doc2 = makeDoc([binFile, truncFile, textFile], {
      resolved_from_commit: "base",
      resolved_to_commit: "snap-2",
    });
    const nextSnap = reconcileDiffReviewState(doc2, saved, () => false, 50);
    expect(nextSnap.viewedFiles.has("assets/logo.png")).toBe(false);
    expect(nextSnap.viewedFiles.has("src/huge.ts")).toBe(false);
    expect(nextSnap.viewedFiles.has("src/normal.ts")).toBe(true);
    expect(nextSnap.invalidatedViewedPaths).toEqual([
      "assets/logo.png",
      "src/huge.ts",
    ]);
    expect(nextSnap.collapsedFiles.has("assets/logo.png")).toBe(false);
    expect(nextSnap.collapsedFiles.has("src/huge.ts")).toBe(false);
    expect(nextSnap.collapsedFiles.has("src/normal.ts")).toBe(true);

    // Document-level truncation also conservatively invalidates on snapshot change.
    const docTrunc = makeDoc([textFile], {
      resolved_from_commit: "base",
      resolved_to_commit: "snap-2",
      truncated_reason: "Aggregate diff exceeds 4 MiB",
    });
    const truncSnap = reconcileDiffReviewState(docTrunc, saved, () => false, 50);
    expect(truncSnap.viewedFiles.has("src/normal.ts")).toBe(false);
    expect(truncSnap.invalidatedViewedPaths).toEqual(["src/normal.ts"]);
  });

  it("resolves active hunk by (filePath, hunkKey) across hunk insertions/deletions and clears if unmatched", () => {
    const fA1 = makeFile("src/a.ts", "const a1 = 1;");
    const fB = makeFile("src/b.ts", "const b1 = 1;");
    const doc1 = makeDoc([fA1, fB]);
    const bHunkKey = computeDiffHunkKey(fB.hunks[0]!);

    const saved = {
      viewedFiles: {},
      collapsedFiles: [],
      knownFilePaths: ["src/a.ts", "src/b.ts"],
      fileFingerprints: {
        "src/a.ts": computeDiffFileFingerprint(fA1),
        "src/b.ts": computeDiffFileFingerprint(fB),
      },
      snapshotIdentity: computeDiffSnapshotIdentity(doc1),
      activeFilePath: "src/b.ts",
      activeHunk: { filePath: "src/b.ts", hunkKey: bHunkKey },
      expandedGaps: {},
      visibleFileLimit: 50,
    };

    // Earlier file src/a.ts gains a second hunk: activeHunk stays pinned to src/b.ts's hunk,
    // resolving to index 2 in the displayed hunk list instead of shifting onto src/a.ts!
    const fA2 = makeFile("src/a.ts", "const a1 = 1;", {
      hunks: [
        ...fA1.hunks,
        {
          header: "@@ -20,1 +21,2 @@",
          lines: [
            { kind: "context", old_line: 20, new_line: 21, text: "const x = 1;" },
            { kind: "add", old_line: null, new_line: 22, text: "const y = 2;" },
          ],
        },
      ],
    });
    const doc2 = makeDoc([fA2, fB], { resolved_to_commit: "to-2" });
    const res = reconcileDiffReviewState(doc2, saved, () => false, 50);
    expect(res.activeHunk).toEqual({
      filePath: "src/b.ts",
      hunkKey: bHunkKey,
    });
    const displayedHunks = [
      { filePath: "src/a.ts", hunkKey: computeDiffHunkKey(fA2.hunks[0]!) },
      { filePath: "src/a.ts", hunkKey: computeDiffHunkKey(fA2.hunks[1]!) },
      { filePath: "src/b.ts", hunkKey: computeDiffHunkKey(fB.hunks[0]!) },
    ];
    expect(resolveActiveHunkIndex(displayedHunks, res.activeHunk)).toBe(2);

    // If the displayed hunk list hides src/b.ts's hunk (e.g. ignore-whitespace or filter),
    // resolveActiveHunkIndex clears to -1 instead of pointing at another file.
    expect(
      resolveActiveHunkIndex(displayedHunks.slice(0, 2), res.activeHunk),
    ).toBe(-1);

    // If src/b.ts's hunk itself changed on refresh, reconcile clears activeHunk to null.
    const fBChanged = makeFile("src/b.ts", "const b1 = 999;");
    const doc3 = makeDoc([fA2, fBChanged], { resolved_to_commit: "to-3" });
    const resUnmatched = reconcileDiffReviewState(doc3, saved, () => false, 50);
    expect(resUnmatched.activeHunk).toBeNull();
  });

  it("on refresh preserves viewed for unchanged files and invalidates only changed files", () => {
    const fA = makeFile("src/a.ts", "const a2 = 2;");
    const fB = makeFile("src/b.ts", "const b2 = 2;");
    const doc1 = makeDoc([fA, fB]);
    const fpA = computeDiffFileFingerprint(fA);
    const fpB = computeDiffFileFingerprint(fB);

    const saved = {
      viewedFiles: { "src/a.ts": fpA, "src/b.ts": fpB },
      collapsedFiles: ["src/a.ts", "src/b.ts"],
      knownFilePaths: ["src/a.ts", "src/b.ts"],
      fileFingerprints: { "src/a.ts": fpA, "src/b.ts": fpB },
      snapshotIdentity: computeDiffSnapshotIdentity(doc1),
      activeFilePath: "src/a.ts",
      activeHunk: {
        filePath: "src/a.ts",
        hunkKey: computeDiffHunkKey(fA.hunks[0]!),
      },
      expandedGaps: {
        "src/a.ts:0": {
          lines: [{ kind: "context", old_line: 1, new_line: 1, text: "a ctx" }],
        },
        "src/b.ts:0": {
          lines: [{ kind: "context", old_line: 1, new_line: 1, text: "b ctx" }],
        },
      },
      visibleFileLimit: 50,
    };

    // Refresh: same snapshot identity for gap retention test, src/a.ts unchanged, src/b.ts changed, new lockfile added.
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

  it("preserves viewed progress, fingerprints, and expanded gaps for __proto__, constructor, and toString across reconciliation", () => {
    const protoFile = makeFile("__proto__", "const proto = 1;");
    const ctorFile = makeFile("constructor", "const ctor = 1;");
    const toStrFile = makeFile("toString", "const toStr = 1;");
    const doc = makeDoc([protoFile, ctorFile, toStrFile]);

    const first = reconcileDiffReviewState(doc, undefined, () => false, 50);
    const viewedFiles: Record<string, string> = Object.create(null);
    for (const f of doc.files) {
      viewedFiles[f.path] = first.fileFingerprints.get(f.path)!;
    }
    const expandedGaps: Record<
      string,
      { lines: Array<{ kind: string; old_line: number; new_line: number; text: string }> }
    > = Object.create(null);
    expandedGaps["__proto__:0"] = {
      lines: [{ kind: "context", old_line: 1, new_line: 1, text: "ctx" }],
    };

    const cachedSnapshot = {
      ...first.snapshot,
      viewedFiles,
      collapsedFiles: ["__proto__", "constructor", "toString"],
      expandedGaps,
    };

    // Round-trip through reconcileDiffReviewState twice to verify snapshot serialization preserves __proto__.
    const second = reconcileDiffReviewState(
      doc,
      cachedSnapshot,
      () => false,
      50,
    );
    expect(second.viewedFiles.has("__proto__")).toBe(true);
    expect(second.viewedFiles.has("constructor")).toBe(true);
    expect(second.viewedFiles.has("toString")).toBe(true);
    expect(second.invalidatedViewedPaths).toEqual([]);
    expect(Object.prototype.hasOwnProperty.call(second.snapshot.viewedFiles, "__proto__")).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(second.snapshot.fileFingerprints, "__proto__")).toBe(true);
    expect(Object.keys(second.expandedGaps)).toEqual(["__proto__:0"]);

    const third = reconcileDiffReviewState(
      doc,
      second.snapshot,
      () => false,
      50,
    );
    expect(third.viewedFiles.has("__proto__")).toBe(true);
    expect(third.viewedFiles.has("constructor")).toBe(true);
    expect(third.viewedFiles.has("toString")).toBe(true);
    expect(Object.keys(third.expandedGaps)).toEqual(["__proto__:0"]);
  });
});

import { describe, expect, it } from "vitest";
import type {
  DiffPreviewSummary,
  EvidenceEntry,
  TranscriptItem,
} from "./bridge-contract";
import {
  buildSessionTurnDiffSummary,
  buildTurnEdits,
  formatTurnPromptSnippet,
  resolveProjectRelativePath,
  resolveTurnScope,
  sameDiffSpec,
  shouldClearTurnFilterForSpec,
  shouldSyncRangeCommits,
  toRepoRelative,
  turnScopeOptionLabel,
} from "./turnDiff";

function makeTurn(
  turnId: string,
  promptId: string,
  promptText: string,
  turnIndex?: number,
): TranscriptItem {
  return {
    kind: "turn",
    turn_id: turnId,
    ...(turnIndex !== undefined ? { turn_index: turnIndex } : {}),
    prompt_id: promptId,
    user_prompt: { text: promptText },
    pre_answer_prose: [],
    activity_groups: [],
    final_answer_markdown: "Done.",
    completion: { state: "completed_collapsed", duration_ms: 100 },
  };
}

function makePreview(path: string, added = 1, removed = 0): DiffPreviewSummary {
  return {
    summary: `Edited ${path} (+${added} -${removed})`,
    old_path: path,
    new_path: path,
    added_lines: added,
    removed_lines: removed,
    omitted_line_count: 0,
    lines: [{ kind: "added", text: "new line" }],
  };
}

describe("turnDiff (Z4)", () => {
  it("groups multi-turn edits, ignores reads/cwd and stale prompt_ids, and preserves previews", () => {
    const transcript: TranscriptItem[] = [
      makeTurn("t1", "p1", "Update   Dashboard\nlayout"),
      makeTurn("t2", "p2", "Apply scripted file-tool edits in workspace a"),
    ];
    const entries: EvidenceEntry[] = [
      {
        call_id: "r1",
        prompt_id: "p1",
        turn_index: 0,
        kind: "read",
        abs_path: "/repo/src/latency.ts",
      },
      {
        call_id: "e1",
        prompt_id: "p1",
        turn_index: 0,
        kind: "edit",
        abs_path: "/repo/src/Dashboard.tsx",
        diff_preview: makePreview("src/Dashboard.tsx", 2, 1),
      },
      // Duplicate call_id should be deduped in both file counts and previews
      {
        call_id: "e1",
        prompt_id: "p1",
        turn_index: 0,
        kind: "edit",
        abs_path: "/repo/src/Dashboard.tsx",
        diff_preview: makePreview("src/Dashboard.tsx", 2, 1),
      },
      {
        call_id: "e2",
        prompt_id: "p2",
        turn_index: 1,
        kind: "write",
        abs_path: "/repo/.workspaces/a/generated.md",
        diff_preview: makePreview(".workspaces/a/generated.md", 3, 0),
      },
      {
        call_id: "e3",
        prompt_id: "p2",
        turn_index: 1,
        kind: "delete",
        abs_path: "/repo/src/obsolete.ts",
        diff_preview: makePreview("src/obsolete.ts", 0, 4),
      },
      // Stale evidence from a rewound prompt_id must not leak into surviving turns
      {
        call_id: "stale",
        prompt_id: "p-rewound",
        turn_index: 1,
        kind: "edit",
        abs_path: "/repo/src/ghost.ts",
        diff_preview: makePreview("src/ghost.ts", 1, 0),
      },
    ];

    const summary = buildSessionTurnDiffSummary(transcript, entries, "/repo");
    expect(summary.turns).toHaveLength(2);

    expect(summary.turns[0].scopeId).toBe("turn:t1");
    expect(summary.turns[0].turnNumber).toBe(1);
    expect(summary.turns[0].promptSnippet).toBe("Update Dashboard layout");
    expect(summary.turns[0].files.map((f) => f.relPath)).toEqual([
      "src/Dashboard.tsx",
    ]);
    expect(summary.turns[0].previews).toHaveLength(1);
    expect(turnScopeOptionLabel(summary.turns[0])).toBe(
      "Turn 1: Update Dashboard layout (1 file)",
    );

    expect(summary.turns[1].scopeId).toBe("turn:t2");
    expect(summary.turns[1].turnNumber).toBe(2);
    expect(summary.turns[1].files.map((f) => f.relPath)).toEqual([
      ".workspaces/a/generated.md",
      "src/obsolete.ts",
    ]);
    expect(summary.turns[1].previews).toHaveLength(2);
    expect(summary.allFiles.map((f) => f.relPath)).toEqual([
      "src/Dashboard.tsx",
      ".workspaces/a/generated.md",
      "src/obsolete.ts",
    ]);
    expect(summary.allPreviews).toHaveLength(3);
  });

  it("truncates long prompt snippets cleanly", () => {
    expect(formatTurnPromptSnippet("   ", 20)).toBe("");
    expect(
      formatTurnPromptSnippet("Refactor the entire authentication pipeline", 20),
    ).toBe("Refactor the entire…");
  });

  it("resolves scopes honestly and invalidates rewound turns", () => {
    const transcript: TranscriptItem[] = [makeTurn("t1", "p1", "First turn")];
    const entries: EvidenceEntry[] = [
      {
        call_id: "e1",
        prompt_id: "p1",
        turn_index: 0,
        kind: "edit",
        abs_path: "/repo/a.ts",
        diff_preview: makePreview("a.ts", 1, 1),
      },
    ];
    const summary = buildSessionTurnDiffSummary(transcript, entries, "/repo");

    const allScope = resolveTurnScope(summary, "all");
    expect(allScope.valid).toBe(true);
    expect(allScope.paths).toEqual([]);

    const agentAll = resolveTurnScope(summary, "agent_all");
    expect(agentAll.valid).toBe(true);
    expect(agentAll.paths).toEqual(["a.ts"]);
    expect(agentAll.banner).toContain("Working copy · may include other edits");
    expect(agentAll.previews).toHaveLength(1);

    const turn1 = resolveTurnScope(summary, "turn:t1");
    expect(turn1.valid).toBe(true);
    expect(turn1.banner).toContain("Working copy · may include other edits");
    expect(turn1.banner).toContain("Turn 1");

    const missing = resolveTurnScope(summary, "turn:t2");
    expect(missing.valid).toBe(false);
    expect(missing.paths).toEqual([]);
  });

  it("clears turn filter for non-working-copy diff specs only", () => {
    expect(shouldClearTurnFilterForSpec({ kind: "working_copy" })).toBe(false);
    expect(shouldClearTurnFilterForSpec({ kind: "branch" })).toBe(true);
    expect(
      shouldClearTurnFilterForSpec({ kind: "revision", rev: "@-" }),
    ).toBe(true);
    expect(
      shouldClearTurnFilterForSpec({ kind: "range", from: "@-", to: "@" }),
    ).toBe(true);
  });

  it("guards rangeCommits sync against stale, loading, or mismatched-spec responses", () => {
    expect(sameDiffSpec({ kind: "branch" }, { kind: "branch" })).toBe(true);
    expect(sameDiffSpec({ kind: "branch" }, { kind: "working_copy" })).toBe(
      false,
    );
    expect(
      sameDiffSpec(
        { kind: "revision", rev: " @- " },
        { kind: "revision", rev: "@-" },
      ),
    ).toBe(true);
    expect(
      sameDiffSpec(
        { kind: "range", from: "trunk()", to: "@" },
        { kind: "range", from: "@-", to: "@" },
      ),
    ).toBe(false);

    // Fresh matching multi-commit range syncs rangeCommits
    expect(
      shouldSyncRangeCommits({
        isStale: false,
        hasDoc: true,
        selectedCommitId: null,
        loadedSpec: { kind: "branch" },
        currentSpec: { kind: "branch" },
      }),
    ).toBe(true);

    // Loading/stale response from previous multi-commit range must not repopulate rangeCommits
    expect(
      shouldSyncRangeCommits({
        isStale: true,
        hasDoc: true,
        selectedCommitId: null,
        loadedSpec: { kind: "branch" },
        currentSpec: { kind: "working_copy" },
      }),
    ).toBe(false);

    // Even if not flagged stale, mismatched loadedSpec vs currentSpec must not sync
    expect(
      shouldSyncRangeCommits({
        isStale: false,
        hasDoc: true,
        selectedCommitId: null,
        loadedSpec: { kind: "branch" },
        currentSpec: { kind: "working_copy" },
      }),
    ).toBe(false);

    // Selected individual commit tab preserves existing rangeCommits
    expect(
      shouldSyncRangeCommits({
        isStale: false,
        hasDoc: true,
        selectedCommitId: "abc123",
        loadedSpec: { kind: "revision", rev: "abc123" },
        currentSpec: { kind: "revision", rev: "abc123" },
      }),
    ).toBe(false);
  });

  it("uses stable logical turn_index in windowed transcripts and keeps agent_all session-wide", () => {
    const tailTranscript: TranscriptItem[] = [
      makeTurn("t51", "p51", "Visible turn 51", 50),
      makeTurn("t52", "p52", "Visible turn 52", 51),
    ];
    const entries: EvidenceEntry[] = [
      // Prompt-less evidence from unloaded Turn 1 must NOT be misattributed to Turn 51,
      // and MUST still appear in session-wide agent_all.
      {
        call_id: "e0-promptless",
        prompt_id: null,
        turn_index: 0,
        kind: "edit",
        abs_path: "/repo/.workspaces/a/old-promptless.ts",
        diff_preview: makePreview(".workspaces/a/old-promptless.ts", 2, 0),
      },
      // Prompted evidence from unloaded Turn 2 MUST be included in agent_all before loading older history.
      {
        call_id: "e1-unloaded",
        prompt_id: "p2",
        turn_index: 1,
        kind: "write",
        abs_path: "/repo/.workspaces/a/old-prompted.ts",
        diff_preview: makePreview(".workspaces/a/old-prompted.ts", 3, 0),
      },
      // Evidence for visible Turn 51
      {
        call_id: "e50",
        prompt_id: "p51",
        turn_index: 50,
        kind: "edit",
        abs_path: "/repo/.workspaces/a/visible.ts",
        diff_preview: makePreview(".workspaces/a/visible.ts", 1, 1),
      },
      // Stale/rewound entry conflicting with Turn 51 must remain excluded
      {
        call_id: "e50-stale",
        prompt_id: "p51-rewound",
        turn_index: 50,
        kind: "edit",
        abs_path: "/repo/ghost-51.ts",
        diff_preview: makePreview("ghost-51.ts", 1, 0),
      },
      // Stale/rewound entry past the tail must remain excluded
      {
        call_id: "e60-stale",
        prompt_id: "p61-rewound",
        turn_index: 60,
        kind: "edit",
        abs_path: "/repo/ghost-61.ts",
        diff_preview: makePreview("ghost-61.ts", 1, 0),
      },
    ];

    const windowedSummary = buildSessionTurnDiffSummary(
      tailTranscript,
      entries,
      "/repo",
    );

    // Only Turn 51 is in the materialized turn list, with absolute turnNumber 51 and ONLY its own edit.
    expect(windowedSummary.turns).toHaveLength(1);
    expect(windowedSummary.turns[0].turnId).toBe("t51");
    expect(windowedSummary.turns[0].turnNumber).toBe(51);
    expect(windowedSummary.turns[0].files.map((f) => f.relPath)).toEqual([
      ".workspaces/a/visible.ts",
    ]);

    // Session-wide agent_all already includes unloaded Turn 1 & Turn 2 edits and resolves workspace "a".
    expect(windowedSummary.allFiles.map((f) => f.relPath)).toEqual([
      ".workspaces/a/old-promptless.ts",
      ".workspaces/a/old-prompted.ts",
      ".workspaces/a/visible.ts",
    ]);
    expect(windowedSummary.allWorkspace).toBe("a");
    expect(windowedSummary.allPreviews.map((p) => p.turnNumber)).toEqual([
      1, 2, 51,
    ]);

    // Loading older history must NOT change agent_all's file set, previews, or workspace.
    const fullTranscript: TranscriptItem[] = [
      makeTurn("t1", "p1", "Turn 1", 0),
      makeTurn("t2", "p2", "Turn 2", 1),
      ...tailTranscript,
    ];
    const fullSummary = buildSessionTurnDiffSummary(
      fullTranscript,
      entries,
      "/repo",
    );
    expect(fullSummary.allFiles.map((f) => f.relPath)).toEqual(
      windowedSummary.allFiles.map((f) => f.relPath),
    );
    expect(fullSummary.allWorkspace).toBe(windowedSummary.allWorkspace);
    expect(fullSummary.allPreviews.map((p) => p.turnNumber)).toEqual([
      1, 2, 51,
    ]);
  });

  it("excludes stale rewound entries at or beyond the materialized window while keeping valid evicted subagent edits", () => {
    const tailTranscript: TranscriptItem[] = [
      makeTurn("t4", "p4-new", "Turn 4", 3),
      makeTurn("t5", "p5", "Turn 5", 4),
    ];
    const entries: EvidenceEntry[] = [
      // Valid surviving subagent edit from an evicted turn (turn 0).
      {
        call_id: "sub-evicted-valid",
        prompt_id: "p1",
        turn_index: 0,
        kind: "edit",
        abs_path: "/repo/src/evicted-valid.ts",
        subagent_id: "sub-1",
      },
      // Stale rewound subagent edit targeting materialized turn 3 with old prompt_id.
      {
        call_id: "sub-rewound-materialized",
        prompt_id: "p4-old",
        turn_index: 3,
        kind: "edit",
        abs_path: "/repo/src/rewound-stale.ts",
        subagent_id: "sub-2",
      },
      // Valid materialized turn 4 edit.
      {
        call_id: "main-t5",
        prompt_id: "p5",
        turn_index: 4,
        kind: "edit",
        abs_path: "/repo/src/current.ts",
      },
    ];

    const summary = buildSessionTurnDiffSummary(
      tailTranscript,
      entries,
      "/repo",
    );
    expect(summary.allFiles.map((f) => f.relPath)).toEqual([
      "src/evicted-valid.ts",
      "src/current.ts",
    ]);
    expect(summary.turns.map((t) => t.turnId)).toEqual(["t5"]);
  });
});

describe("unloaded edits and authoritative refreshes", () => {
  const entry: EvidenceEntry = {
    call_id: "early",
    prompt_id: "p1",
    turn_index: 0,
    kind: "edit",
    abs_path: "/repo/src/early.ts",
    diff_preview: makePreview("src/early.ts"),
  };
  const later = makeTurn("t9", "p9", "No edits", 8);
  it("keeps all agent edits selectable when no loaded turn has edits", () => {
    const summary = buildSessionTurnDiffSummary(
      [later],
      [entry, entry],
      "/repo",
    );
    expect(summary.turns).toEqual([]);
    expect(summary.allFiles).toHaveLength(1);
    const resolved = resolveTurnScope(summary, "agent_all");
    expect(resolved.valid).toBe(true);
    expect(resolved.paths).toEqual(["src/early.ts"]);
    expect(resolved.previews).toHaveLength(1);
    expect(resolveTurnScope(summary, "turn:t1").valid).toBe(false);
  });
  it("materializes an earlier turn once and invalidates both scopes on empty success", () => {
    const turns = [makeTurn("t1", "p1", "Earlier edit", 0), later];
    const loaded = buildSessionTurnDiffSummary(turns, [entry], "/repo");
    const empty = buildSessionTurnDiffSummary(turns, [], "/repo");
    for (const scope of ["turn:t1", "agent_all"] as const) {
      expect(resolveTurnScope(loaded, scope).paths).toEqual(["src/early.ts"]);
      expect(resolveTurnScope(empty, scope).valid).toBe(false);
    }
    expect(resolveTurnScope(empty, "all").valid).toBe(true);
  });
});

describe("project-root containment (out-of-project filtering)", () => {
  it("resolves in-project paths and rejects out-of-project, traversal, and invalid paths", () => {
    expect(resolveProjectRelativePath("/repo/src/a.ts", "/repo")).toBe(
      "src/a.ts",
    );
    expect(resolveProjectRelativePath("/repo/src/a.ts", "/repo///")).toBe(
      "src/a.ts",
    );
    expect(
      resolveProjectRelativePath("/repo/src/./sub/../a.ts", "/repo/"),
    ).toBe("src/a.ts");
    expect(
      resolveProjectRelativePath(
        "/repo/.workspaces/fix-1/src/a.ts",
        "/repo",
      ),
    ).toBe(".workspaces/fix-1/src/a.ts");
    expect(resolveProjectRelativePath(".//repo2/a", "/repo/")).toBe("repo2/a");
    expect(resolveProjectRelativePath("./src/a.ts", "/repo")).toBe("src/a.ts");
    expect(resolveProjectRelativePath("/repo/ lead.ts ", "/repo")).toBe(
      " lead.ts ",
    );

    // Out-of-project absolute paths
    expect(resolveProjectRelativePath("/repo2/a", "/repo")).toBeNull();
    expect(resolveProjectRelativePath("/repo-other/foo.ts", "/repo")).toBeNull();
    expect(resolveProjectRelativePath("/etc/hosts", "/repo")).toBeNull();
    expect(
      resolveProjectRelativePath(
        "/Users/timo/.local/share/polytoken/sessions-v1/abc/scratch/user_feedback.md",
        "/Users/timo/src/polytome",
      ),
    ).toBeNull();

    // Traversal escaping root
    expect(resolveProjectRelativePath("../outside.md", "/repo")).toBeNull();
    expect(
      resolveProjectRelativePath("src/../../outside.md", "/repo"),
    ).toBeNull();
    expect(
      resolveProjectRelativePath("/repo/../etc/hosts", "/repo"),
    ).toBeNull();

    // Windows drive prefixes / backslashes / root-only / missing projectPath
    expect(resolveProjectRelativePath("C:/repo/a.ts", "/repo")).toBeNull();
    expect(resolveProjectRelativePath("C:\\repo\\a.ts", "/repo")).toBeNull();
    expect(resolveProjectRelativePath("\\etc\\hosts", "/repo")).toBeNull();
    expect(resolveProjectRelativePath("/repo", "/repo")).toBeNull();
    expect(resolveProjectRelativePath("/repo/", "/repo")).toBeNull();
    expect(resolveProjectRelativePath(".", "/repo")).toBeNull();
    expect(resolveProjectRelativePath("/repo/src/a.ts", undefined)).toBeNull();
  });

  it("marks out-of-project paths with inProject=false in toRepoRelative", () => {
    expect(toRepoRelative("/repo/src/app.ts", "/repo")).toEqual({
      relPath: "src/app.ts",
      displayPath: "src/app.ts",
      workspace: null,
      inProject: true,
    });
    expect(
      toRepoRelative("/repo/.workspaces/ws-a/src/app.ts", "/repo"),
    ).toEqual({
      relPath: ".workspaces/ws-a/src/app.ts",
      displayPath: "src/app.ts",
      workspace: "ws-a",
      inProject: true,
    });
    expect(
      toRepoRelative(
        "/Users/timo/.local/share/polytoken/sessions-v1/s1/scratch/user_feedback.md",
        "/repo",
      ).inProject,
    ).toBe(false);
    expect(toRepoRelative("/repo-sibling/a.ts", "/repo").inProject).toBe(false);
  });

  it("filters out-of-project edits from buildTurnEdits and buildSessionTurnDiffSummary", () => {
    const transcript: TranscriptItem[] = [
      makeTurn("t1", "p1", "Scratch only turn", 0),
      makeTurn("t2", "p2", "Mixed turn", 1),
    ];
    const entries: EvidenceEntry[] = [
      {
        call_id: "c-scratch",
        prompt_id: "p1",
        turn_index: 0,
        kind: "write",
        abs_path:
          "/Users/timo/.local/share/polytoken/sessions-v1/s1/scratch/user_feedback.md",
        diff_preview: makePreview("user_feedback.md", 10, 0),
      },
      {
        call_id: "c-etc",
        prompt_id: "p2",
        turn_index: 1,
        kind: "edit",
        abs_path: "/etc/hosts",
        diff_preview: makePreview("/etc/hosts", 1, 0),
      },
      {
        call_id: "c-sibling",
        prompt_id: "p2",
        turn_index: 1,
        kind: "edit",
        abs_path: "/repo-sibling/a.ts",
        diff_preview: makePreview("/repo-sibling/a.ts", 2, 0),
      },
      {
        call_id: "c-traversal",
        prompt_id: "p2",
        turn_index: 1,
        kind: "edit",
        abs_path: "../outside.md",
        diff_preview: makePreview("../outside.md", 1, 0),
      },
      {
        call_id: "c-in-project",
        prompt_id: "p2",
        turn_index: 1,
        kind: "edit",
        abs_path: "/repo/src/app.ts",
        diff_preview: makePreview("src/app.ts", 3, 1),
      },
      {
        call_id: "c-ws",
        prompt_id: "p2",
        turn_index: 1,
        kind: "write",
        abs_path: "/repo/.workspaces/fix-1/src/util.ts",
        diff_preview: makePreview(".workspaces/fix-1/src/util.ts", 5, 0),
      },
    ];

    const edits = buildTurnEdits(entries, "/repo");
    expect(edits.map((e) => e.relPath)).toEqual([
      "src/app.ts",
      ".workspaces/fix-1/src/util.ts",
    ]);

    const summary = buildSessionTurnDiffSummary(transcript, entries, "/repo");
    // Turn 1 had only a scratch edit, so it is omitted from turns.
    expect(summary.turns.map((t) => t.turnId)).toEqual(["t2"]);
    expect(summary.turns[0].files.map((f) => f.relPath)).toEqual([
      "src/app.ts",
      ".workspaces/fix-1/src/util.ts",
    ]);
    expect(summary.allFiles.map((f) => f.relPath)).toEqual([
      "src/app.ts",
      ".workspaces/fix-1/src/util.ts",
    ]);
    expect(summary.allPreviews.map((p) => p.relPath)).toEqual([
      "src/app.ts",
      ".workspaces/fix-1/src/util.ts",
    ]);
  });
});

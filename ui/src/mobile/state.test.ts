import { describe, expect, it, vi } from "vitest";
import type { PendingInterrogative, SessionSummary, UpdateStateSnapshot } from "../bridge-contract";
import type { Session } from "../model";
import {
  answerSummary,
  archiveConfirmStep,
  archiveRiskText,
  buildAnswersResponse,
  clearSendError,
  combineFailedPromptText,
  createHostUpdateController,
  draftAnswersText,
  editedFiles,
  editedLabel,
  filterCounts,
  formatHostVersion,
  hostBuildKey,
  hostReloadView,
  hostUpdateView,
  isAnswered,
  isAtLiveEdge,
  isPermissiveMode,
  lastUpdatedLabel,
  liveSummary,
  matchesFilter,
  needsYou,
  nextWaiting,
  normalizeStack,
  openThread,
  parseProgress,
  parseUi,
  permissionDetails,
  pop,
  push,
  replaceThreadId,
  requestRace,
  rowDetail,
  rowState,
  runningAction,
  selectOption,
  serializeUi,
  setSendError,
  shortAgo,
  shouldApplyHostUpdate,
  splitContext,
  swipeReduce,
  todoSummary,
  transferSendError,
  turnRuleLabel,
  type RowInfo,
  type Screen,
  type Turn,
} from "./state";

function session(id: string, o: Partial<Session> = {}): Session {
  return {
    id,
    title: id,
    project: "polytome",
    projectPath: "/src/polytome",
    host: "mac-mini",
    hostId: "ssh:mac-mini",
    running: true,
    attachments: [],
    ...o,
  };
}

function summary(kind?: string, text?: string): SessionSummary {
  return {
    activity: {
      turn_in_flight: false,
      active_job_count: 0,
      active_service_count: 0,
      waiting_interrogative: kind ? { id: "r", kind: kind as never, summary: text } : null,
      unread_completion: false,
      discreet_error: null,
    },
  } as SessionSummary;
}

function row(id: string, state: RowInfo["state"], o: Partial<Session> = {}): RowInfo {
  return { session: session(id, o), state, detail: "" };
}

describe("rows and filters", () => {
  it("derives row state from waiting kind, activity and drafts", () => {
    expect(rowState(session("a"), summary("permission"))).toBe("permission");
    expect(rowState(session("a"), summary("ask_user_question"))).toBe("interview");
    expect(rowState(session("a"), summary("confirmation"))).toBe("waiting");
    expect(rowState(session("a", { turnInFlight: true }))).toBe("running");
    expect(rowState(session("a", { unreadError: true }))).toBe("failed");
    expect(rowState(session("a", { unread: true }))).toBe("unread");
    expect(rowState(session("new:a", { isDraft: true }))).toBe("draft");
    expect(rowState(session("a"), undefined, true)).toBe("draft");
    expect(rowState(session("a"))).toBe("idle");
  });

  it("shows one detail line, preferring the blocker summary", () => {
    expect(rowDetail(session("a", { latestFyi: "fyi" }), summary("permission", "Run cargo\ntest"))).toBe(
      "Run cargo test",
    );
    expect(rowDetail(session("a", { latestFyi: "fyi" }), undefined, "draft text")).toBe("draft text");
    expect(rowDetail(session("a", { latestFyi: "fyi" }))).toBe("fyi");
  });

  it("counts filters and builds the live summary", () => {
    const rows = [
      row("p", "permission"),
      row("i", "interview"),
      row("r", "running"),
      row("u", "unread", { unread: true }),
      row("f", "failed", { unreadError: true }),
    ];
    expect(filterCounts(rows)).toEqual({ all: 5, waiting: 2, running: 1, unread: 2, failed: 1 });
    expect(matchesFilter(row("j", "idle", { hasActiveJobs: true }), "running")).toBe(true);
    expect(liveSummary(rows, 2)).toBe("2 waiting · 1 running · 2 hosts");
    expect(liveSummary([], 1)).toBe("0 waiting · 0 running · 1 host");
  });

  it("caps Needs you at two blockers, most recent first", () => {
    const rows = [
      row("old", "permission", { lastActiveAtMs: 1 }),
      row("new", "interview", { lastActiveAtMs: 3 }),
      row("mid", "waiting", { lastActiveAtMs: 2 }),
      row("idle", "idle", { lastActiveAtMs: 9 }),
    ];
    const n = needsYou(rows);
    expect(n.total).toBe(3);
    expect(n.shown.map((r) => r.session.id)).toEqual(["new", "mid"]);
    expect(nextWaiting(rows, "new")).toEqual({ count: 2, first: "mid" });
  });
});

describe("swipe to archive", () => {
  it("requires a second press on the open row", () => {
    let s = swipeReduce({ openId: null, armedId: null }, { type: "open", id: "a" }).state;
    expect(s).toEqual({ openId: "a", armedId: null });
    const first = swipeReduce(s, { type: "press", id: "a" });
    expect(first.archive).toBeUndefined();
    expect(first.state.armedId).toBe("a");
    const second = swipeReduce(first.state, { type: "press", id: "a" });
    expect(second.archive).toBe("a");
    expect(second.state).toEqual({ openId: null, armedId: null });
  });

  it("ignores presses on closed rows and disarms when another row opens", () => {
    const s = { openId: "a", armedId: "a" };
    expect(swipeReduce(s, { type: "press", id: "b" }).archive).toBeUndefined();
    expect(swipeReduce(s, { type: "open", id: "b" }).state).toEqual({ openId: "b", armedId: null });
    expect(swipeReduce(s, { type: "close" }).state).toEqual({ openId: null, armedId: null });
  });

  it("thread archive confirms in two steps and names active work", () => {
    expect(archiveConfirmStep(0)).toEqual({ step: 1, archive: false });
    expect(archiveConfirmStep(1)).toEqual({ step: 1, archive: true });
    expect(archiveRiskText("Fix", ["active turn", "2 running jobs"])).toBe(
      "Stops the daemon for Fix, interrupting active turn and 2 running jobs. History stays.",
    );
    expect(archiveRiskText("Fix")).toBe("Stops the daemon for Fix. History stays.");
  });
});

describe("navigation stack", () => {
  it("pushes and pops within Sessions → Thread → …", () => {
    let s: Screen[] = openThread("a");
    s = push(s, { kind: "interview", id: "a", requestId: "r" });
    s = push(s, { kind: "context", id: "a", requestId: "r", question: 1 });
    expect(s.map((x) => x.kind)).toEqual(["sessions", "thread", "interview", "context"]);
    s = pop(s);
    expect(s.at(-1)?.kind).toBe("interview");
    expect(pop([{ kind: "sessions" }])).toEqual([{ kind: "sessions" }]);
  });

  it("drops invalid nesting from restored state", () => {
    expect(normalizeStack(null)).toEqual([{ kind: "sessions" }]);
    expect(
      normalizeStack([{ kind: "sessions" }, { kind: "interview", id: "a", requestId: "r" }]),
    ).toEqual([{ kind: "sessions" }]);
    expect(
      normalizeStack([
        { kind: "sessions" },
        { kind: "thread", id: "a" },
        { kind: "artifact", id: "b", path: "x.html" },
      ]).length,
    ).toBe(2);
  });

  it("rewrites draft ids after promotion only when still on the stack", () => {
    const s = replaceThreadId(openThread("new:1"), "new:1", "local:abc");
    expect(s[1]).toEqual({ kind: "thread", id: "local:abc" });

    const other = openThread("local:other");
    expect(replaceThreadId(other, "new:1", "local:abc")).toBe(other);
  });

  it("round-trips persisted UI and tolerates garbage", () => {
    const ui = {
      stack: openThread("a"),
      sheet: { type: "overview" as const, tab: "jobs" as const },
      filter: "waiting" as const,
      scroll: { "thread:a": 120 },
    };
    expect(parseUi(serializeUi(ui))).toEqual(ui);
    expect(parseUi("{not json").stack).toEqual([{ kind: "sessions" }]);
    expect(parseUi(JSON.stringify({ filter: "bogus", sheet: { type: "nope" } }))).toMatchObject({
      filter: "all",
      sheet: null,
    });
  });
});

describe("times", () => {
  it("formats short ages and last-updated labels", () => {
    const now = 10_000_000;
    expect(shortAgo(now - 10_000, now)).toBe("now");
    expect(shortAgo(now - 120_000, now)).toBe("2m");
    expect(shortAgo(now - 3 * 3_600_000, now)).toBe("3h");
    expect(shortAgo(now - 30 * 3_600_000, now)).toBe("yesterday");
    expect(lastUpdatedLabel(null, now)).toBe("never");
    expect(lastUpdatedLabel(now - 5_000, now)).toBe("just now");
    expect(lastUpdatedLabel(now - 120_000, now)).toBe("2m ago");
  });
});

describe("thread helpers", () => {
  it("summarizes todos", () => {
    expect(
      todoSummary([
        { id: "1", title: "a", status: "done", depends_on: [] },
        { id: "2", title: "b", status: "in_progress", depends_on: [] },
        { id: "3", title: "c", status: "pending", depends_on: [] },
      ]),
    ).toEqual({ total: 3, done: 1, current: "b" });
  });

  it("turns Stop into Steer when a prompt is queued", () => {
    expect(runningAction(false, 2)).toBeNull();
    expect(runningAction(true, 0)).toBe("stop");
    expect(runningAction(true, 1)).toBe("steer");
  });

  it("counts edited files from diff previews", () => {
    const files = editedFiles([
      {
        group_id: "g",
        kind: "edit",
        label: "",
        in_progress: false,
        items: [
          { diff_preview: { new_path: "a.rs", added_lines: 3, removed_lines: 1 } },
          { diff_preview: { new_path: "a.rs", added_lines: 2, removed_lines: 0 } },
          { diff_preview: null },
          { diff_preview: { new_path: "b.rs", added_lines: 1, removed_lines: 4 } },
        ] as never,
      },
    ]);
    expect(files).toEqual([
      { path: "a.rs", add: 5, del: 1 },
      { path: "b.rs", add: 1, del: 4 },
    ]);
    expect(editedLabel(files)).toBe("Edited 2 files");
    expect(editedLabel(files.slice(0, 1))).toBe("Edited 1 file");
  });

  it("labels the elapsed rule", () => {
    const base = { kind: "turn", turn_id: "t", pre_answer_prose: [], activity_groups: [], final_answer_markdown: null } as unknown as Turn;
    expect(turnRuleLabel({ ...base, completion: { state: "completed_collapsed", duration_ms: 54_000 } }, 0).text).toBe("54s");
    expect(turnRuleLabel({ ...base, completion: { state: "failed", duration_ms: 24_000, error_message: "x" } }, 0)).toEqual({
      text: "24s · Failed",
      tone: "failed",
    });
    expect(turnRuleLabel({ ...base, completion: { state: "in_progress", started_at_ms: 1_000 } }, 39_000).tone).toBe("live");
  });

  it("follows only at the live edge", () => {
    expect(isAtLiveEdge(964, 2000, 1000)).toBe(true);
    expect(isAtLiveEdge(900, 2000, 1000)).toBe(false);
  });
});

describe("permissions", () => {
  const req: PendingInterrogative = {
    id: "p1",
    kind: "permission",
    payload: {
      permission_tool_call: { tool_name: "shell_exec", input: { command: "a \\\n && b", cwd: "/w" } },
      permission_candidate_rule: { candidate_rule_raw: "shell_exec(a:*)", keep_targets: ["session", "user"], default_target: "user" },
    },
  };

  it("extracts tool, directory and the full multiline command", () => {
    const d = permissionDetails(req, "/fallback");
    expect(d.tool).toBe("shell_exec");
    expect(d.cwd).toBe("/w");
    expect(d.command).toBe("a \\\n && b");
    expect(d.rule).toBe("shell_exec(a:*)");
    expect(d.scopes.map((s) => s.target)).toEqual(["session", "user"]);
    expect(d.defaultScope).toBe("user");
  });

  it("falls back to the session directory and JSON input", () => {
    const d = permissionDetails(
      { id: "p", kind: "permission", payload: { permission_tool_call: { tool_name: "write", input: { path: "", x: 1 } } } },
      "/cwd",
    );
    expect(d.cwd).toBe("/cwd");
    expect(d.command).toContain('"x": 1');
    expect(d.scopes[0].target).toBe("session");
  });

  it("flags permissive modes only", () => {
    expect(isPermissiveMode("standard")).toBe(false);
    expect(isPermissiveMode("bypass")).toBe(true);
    expect(isPermissiveMode("bypass_plus")).toBe(true);
    expect(isPermissiveMode("autonomous")).toBe(true);
  });
});

describe("interviews", () => {
  const qs = [
    { id: "q1", question: "Pick", mode: "single_select" as const, options: [{ id: "a", label: "A", description: "" }, { id: "b", label: "B", description: "" }] },
    { id: "q2", question: "Many", mode: "multi_select" as const, allow_free_text: false, options: [{ id: "x", label: "X", description: "" }, { id: "y", label: "Y", description: "" }] },
    { id: "q3", question: "Text", mode: "text" as const },
  ];

  it("selects single and multi options without auto-advancing", () => {
    let a = selectOption(qs[0], undefined, "a");
    expect(a.optionIds).toEqual(["a"]);
    a = selectOption(qs[0], a, "b");
    expect(a.optionIds).toEqual(["b"]);
    let m = selectOption(qs[1], undefined, "x");
    m = selectOption(qs[1], m, "y");
    expect(m.optionIds).toEqual(["x", "y"]);
    m = selectOption(qs[1], m, "x");
    expect(m.optionIds).toEqual(["y"]);
  });

  it("builds the respond payload and review summaries", () => {
    const progress = {
      step: 2,
      reviewing: true,
      answers: {
        q1: { optionIds: ["a"], text: "because" },
        q2: { optionIds: ["y"], text: "ignored" },
        q3: { optionIds: [], text: " free " },
      },
    };
    expect(qs.every((q) => isAnswered(q, progress.answers[q.id as keyof typeof progress.answers]))).toBe(true);
    expect(buildAnswersResponse(qs, progress)).toEqual({
      kind: "ask_user_question_answers",
      answers: [
        { question_id: "q1", selected_option_ids: ["a"], free_text: "because" },
        { question_id: "q2", selected_option_ids: ["y"], free_text: null },
        { question_id: "q3", free_text: "free" },
      ],
    });
    expect(answerSummary(qs[0], progress.answers.q1)).toBe("A — because");
    expect(draftAnswersText(qs, progress)).toContain("Q3. Text\nfree");
  });

  it("restores saved progress defensively", () => {
    expect(parseProgress('{"step":9,"answers":{"q1":{"optionIds":["a",3],"text":"t"}}}', 3)).toEqual({
      step: 2,
      reviewing: false,
      answers: { q1: { optionIds: ["a"], text: "t" } },
    });
    expect(parseProgress("nope", 3)).toEqual({ step: 0, reviewing: false, answers: {} });
  });

  it("shows the first context paragraph and whether more exists", () => {
    expect(splitContext("One.\n\nTwo.")).toEqual({ first: "One.", hasMore: true });
    expect(splitContext("### Head\n\nBody")).toEqual({ first: "Body", hasMore: true });
    expect(splitContext("Only")).toEqual({ first: "Only", hasMore: false });
    expect(splitContext(null)).toEqual({ first: "", hasMore: false });
  });

  it("detects multi-client races", () => {
    const pending = [{ id: "r1", kind: "ask_user_question", payload: {} }] as PendingInterrogative[];
    expect(requestRace("r1", pending, new Set())).toBe("pending");
    expect(requestRace("r1", pending, new Set(), new Set(["r1"]))).toBe("submitting");
    expect(requestRace("r1", [], new Set(["r1"]))).toBe("submitted");
    expect(requestRace("r1", [], new Set())).toBe("already_answered");
    // A replacement request has a new id and never inherits the old one.
    expect(requestRace("r1", [{ ...pending[0], id: "r2" }], new Set())).toBe("already_answered");
  });
});

describe("failed prompt recovery text", () => {
  it("combines failed prompt with follow-up without losing either", () => {
    expect(combineFailedPromptText("Original prompt", "")).toBe("Original prompt");
    expect(combineFailedPromptText("Original prompt", "Follow-up")).toBe(
      "Original prompt\n\nFollow-up",
    );
    expect(combineFailedPromptText("Original prompt", "Original prompt")).toBe("Original prompt");
    expect(combineFailedPromptText("", "Follow-up")).toBe("Follow-up");
  });
});

describe("send errors", () => {
  it("persists, transfers on draft promotion, and guards clears with send-attempt ids", () => {
    let errors = setSendError({}, "new:1", "Not confirmed. Check the session before retrying.", 1);
    expect(errors["new:1"]).toEqual({
      message: "Not confirmed. Check the session before retrying.",
      attemptId: 1,
    });

    errors = transferSendError(errors, "new:1", "local:s1");
    expect(errors["new:1"]).toBeUndefined();
    expect(errors["local:s1"]).toEqual({
      message: "Not confirmed. Check the session before retrying.",
      attemptId: 1,
    });

    // Preserves a newer error already recorded on the target id.
    const both = {
      "new:2": { message: "old", attemptId: 1 },
      "local:s2": { message: "newer", attemptId: 2 },
    };
    expect(transferSendError(both, "new:2", "local:s2")).toEqual({
      "local:s2": { message: "newer", attemptId: 2 },
    });

    // A late first-send success (attempt 1) must NOT clear a newer follow-up error (attempt 2).
    let raced = setSendError({}, "local:s1", "Follow-up failed", 2);
    expect(clearSendError(raced, "local:s1", 1)).toBe(raced);
    expect(raced["local:s1"]?.message).toBe("Follow-up failed");

    // A late first-send failure (attempt 1) must NOT overwrite a newer follow-up error (attempt 2).
    expect(setSendError(raced, "local:s1", "Older first send failed", 1)).toBe(raced);
    expect(raced["local:s1"]).toEqual({ message: "Follow-up failed", attemptId: 2 });

    // A same-attempt or newer attempt write updates the stored error.
    const sameAttempt = setSendError(raced, "local:s1", "Updated follow-up error", 2);
    expect(sameAttempt["local:s1"]).toEqual({ message: "Updated follow-up error", attemptId: 2 });
    const newerAttempt = setSendError(sameAttempt, "local:s1", "Third attempt failed", 3);
    expect(newerAttempt["local:s1"]).toEqual({ message: "Third attempt failed", attemptId: 3 });

    // A subsequent successful send (attempt >= 2) clears the error.
    expect(clearSendError(raced, "local:s1", 3)).toEqual({});

    // Explicit user dismiss (no attemptId) always clears the error.
    expect(clearSendError(raced, "local:s1")).toEqual({});
    expect(clearSendError({}, "missing")).toEqual({});
  });
});

describe("host updates", () => {
  const snap = (
    status: UpdateStateSnapshot["status"],
    extra: Partial<UpdateStateSnapshot> = {},
  ): UpdateStateSnapshot => ({
    state_revision: 1,
    current_version: "0.1.0",
    commit_sha: "abc1234deadbeef",
    status,
    ...extra,
  });

  it("bootstraps get_update_state and respects state_revision ordering on update_state_changed", async () => {
    const observed: (UpdateStateSnapshot | null)[] = [];
    const call = vi.fn(async () => snap("idle", { state_revision: 2 }));
    const ctrl = createHostUpdateController({
      call,
      isConnected: () => true,
      onStateChange: (s) => observed.push(s),
    });

    await ctrl.bootstrap();
    expect(call).toHaveBeenCalledWith({ type: "get_update_state" });
    expect(ctrl.getInitialHostBuild()).toBe("0.1.0:abc1234deadbeef");
    expect(ctrl.getState()?.status).toBe("idle");

    // Stale or duplicate revision is ignored.
    ctrl.handleBridgeEvent({
      type: "update_state_changed",
      state: snap("available", { state_revision: 1, target_version: "0.2.0" }),
    });
    ctrl.handleBridgeEvent({
      type: "update_state_changed",
      state: snap("available", { state_revision: 2, target_version: "0.2.0" }),
    });
    expect(ctrl.getState()?.status).toBe("idle");

    // Higher revision is applied live.
    ctrl.handleBridgeEvent({
      type: "update_state_changed",
      state: snap("available", { state_revision: 3, target_version: "0.2.0" }),
    });
    expect(ctrl.getState()?.status).toBe("available");
    expect(ctrl.getState()?.target_version).toBe("0.2.0");
    expect(observed).toHaveLength(2);

    // A build change resets revision ordering cleanly.
    expect(
      shouldApplyHostUpdate(
        snap("installing", { state_revision: 9 }),
        snap("idle", { state_revision: 1, current_version: "0.2.0", commit_sha: "fed9876" }),
      ),
    ).toBe(true);
    expect(hostBuildKey(snap("idle", { commit_sha: null }))).toBe("0.1.0:");
  });

  it("invokes check_for_update and install_update and guards disconnected or busy states", async () => {
    let connected = false;
    const call = vi.fn(async (req: { type: string }) => {
      if (req.type === "get_update_state") return snap("idle", { state_revision: 1 });
      if (req.type === "check_for_update") {
        return snap("available", { state_revision: 2, target_version: "0.2.0" });
      }
      if (req.type === "install_update") {
        return snap("downloading", { state_revision: 3, target_version: "0.2.0", progress_percent: 15 });
      }
      if (req.type === "commit_update_install") {
        return snap("installing", { state_revision: 5, target_version: "0.2.0" });
      }
      throw new Error("unexpected");
    });

    const beforeReload = vi.fn();
    const ctrl = createHostUpdateController({
      call,
      isConnected: () => connected,
      beforeReload,
    });

    await ctrl.bootstrap();

    // Disconnected guard blocks both check and install.
    await ctrl.checkForHostUpdate();
    await ctrl.installHostUpdate();
    expect(call).toHaveBeenCalledTimes(1);

    // Connected check transitions to available.
    connected = true;
    await ctrl.checkForHostUpdate();
    expect(call).toHaveBeenLastCalledWith({ type: "check_for_update" });
    expect(ctrl.getState()?.status).toBe("available");

    // Connected install transitions to downloading and flushes UI state first.
    await ctrl.installHostUpdate();
    expect(call).toHaveBeenLastCalledWith({ type: "install_update" });
    expect(beforeReload).toHaveBeenCalledTimes(1);
    expect(ctrl.getState()?.status).toBe("downloading");

    // Already downloading/installing blocks duplicate install or check calls.
    await ctrl.installHostUpdate();
    await ctrl.checkForHostUpdate();
    expect(call).toHaveBeenCalledTimes(3);

    // Transitioning to ready_to_install after initiating install commits the install.
    ctrl.handleBridgeEvent({
      type: "update_state_changed",
      state: snap("ready_to_install", { state_revision: 4, target_version: "0.2.0" }),
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(call).toHaveBeenLastCalledWith({ type: "commit_update_install" });
    expect(ctrl.getState()?.status).toBe("installing");
  });

  it("triggers a single clean reload when host version or commit_sha changes on reconnect", async () => {
    let hostSnap = snap("idle", { state_revision: 1, current_version: "0.1.0", commit_sha: "aaa1111" });
    const call = vi.fn(async () => hostSnap);
    const beforeReload = vi.fn();
    const reloadPage = vi.fn();

    const ctrl = createHostUpdateController({
      call,
      isConnected: () => true,
      beforeReload,
      reloadPage,
    });

    await ctrl.bootstrap();
    expect(reloadPage).not.toHaveBeenCalled();

    // Same version & commit_sha on reconnect does NOT reload.
    await ctrl.onReconnected();
    expect(reloadPage).not.toHaveBeenCalled();

    // Different commit_sha (or version) on reconnect flushes state and triggers reload once.
    hostSnap = snap("idle", { state_revision: 1, current_version: "0.1.0", commit_sha: "bbb2222" });
    await ctrl.onReconnected();
    expect(beforeReload).toHaveBeenCalledTimes(1);
    expect(reloadPage).toHaveBeenCalledTimes(1);

    // Subsequent reconnect doesn't double-reload.
    await ctrl.onReconnected();
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it("tolerates remote_forbidden gracefully on older hosts", async () => {
    const errors: (string | null)[] = [];
    const call = vi.fn(async () => {
      throw { code: "remote_forbidden", message: "updater disabled over remote bridge" };
    });

    const ctrl = createHostUpdateController({
      call,
      isConnected: () => true,
      onError: (e) => errors.push(e),
    });

    await expect(ctrl.bootstrap()).resolves.toBeNull();
    expect(ctrl.getState()).toBeNull();
    expect(ctrl.getInitialHostBuild()).toBeNull();
    await expect(ctrl.onReconnected()).resolves.toBeNull();
    expect(ctrl.getState()).toBeNull();
    expect(errors).toEqual([]);
  });

  it("formats version labels and derives status-appropriate host update views", () => {
    expect(formatHostVersion({ current_version: "0.1.0", commit_sha: "abc123456789" })).toBe(
      "v0.1.0 (abc1234)",
    );
    expect(formatHostVersion({ current_version: "v0.1.0", commit_sha: null })).toBe("v0.1.0");

    expect(hostUpdateView(snap("idle"))).toEqual({
      version: "v0.1.0 (abc1234)",
      action: { kind: "check", label: "Check for updates", disabled: false },
      secondaryAction: null,
      error: "",
    });
    expect(hostUpdateView(snap("checking")).action).toEqual({
      kind: "status",
      label: "Checking…",
      disabled: true,
    });
    expect(hostUpdateView(snap("available", { target_version: "0.2.0" })).action).toEqual({
      kind: "install",
      label: "Update to v0.2.0",
      disabled: false,
      tone: "primary",
    });
    expect(hostUpdateView(snap("downloading", { progress_percent: 42 })).action).toEqual({
      kind: "status",
      label: "Downloading 42%…",
      disabled: true,
    });
    expect(hostUpdateView(snap("ready_to_install"))).toEqual({
      version: "v0.1.0 (abc1234)",
      action: {
        kind: "install",
        label: "Restart to update",
        disabled: false,
        tone: "primary",
      },
      secondaryAction: { kind: "abort", label: "Cancel", disabled: false },
      error: "",
    });
    expect(hostUpdateView(snap("installing")).action).toEqual({
      kind: "status",
      label: "Installing…",
      disabled: true,
    });
    expect(hostUpdateView(snap("error", { error: "Signature mismatch" }))).toEqual({
      version: "v0.1.0 (abc1234)",
      action: { kind: "check", label: "Check for updates", disabled: false },
      secondaryAction: null,
      error: "Signature mismatch",
    });
    expect(hostUpdateView(snap("disabled", { disabled_reason: "dev build" }))).toEqual({
      version: "v0.1.0 (abc1234)",
      action: null,
      secondaryAction: null,
      error: "",
    });
  });

  it("accepts authoritative lower state_revision on same-build reconnect and defers reload when transient input is open", async () => {
    let nextSnap = snap("downloading", { state_revision: 5, progress_percent: 60 });
    let reloaded = 0;
    let canAuto = false;
    const ctrl = createHostUpdateController({
      call: async (req) => {
        if (req.type === "abort_update_install") {
          return snap("available", { state_revision: 6, target_version: "0.2.0" });
        }
        return nextSnap;
      },
      isConnected: () => true,
      canAutoReload: () => canAuto,
      reloadPage: () => {
        reloaded += 1;
      },
    });

    await ctrl.bootstrap();
    expect(ctrl.getState()?.status).toBe("downloading");

    // Same-build restart resets state_revision back to 1 -> must still be accepted on reconnect.
    nextSnap = snap("idle", { state_revision: 1 });
    await ctrl.onReconnected();
    expect(ctrl.getState()?.status).toBe("idle");
    expect(ctrl.getState()?.state_revision).toBe(1);
    expect(reloaded).toBe(0);

    // Build change with transient input open defers reload instead of wiping input.
    nextSnap = snap("idle", { current_version: "0.2.0", commit_sha: "def5678", state_revision: 1 });
    await ctrl.onReconnected();
    expect(reloaded).toBe(0);
    expect(ctrl.isReloadPending()).toBe(true);

    canAuto = true;
    ctrl.reloadNow();
    expect(reloaded).toBe(1);
    expect(ctrl.isReloadPending()).toBe(false);
  });

  it("aborts auto-reload when transient input opens or connectivity drops during persistence drain and disables reload while offline", async () => {
    let nextSnap = snap("idle", { current_version: "0.1.0", commit_sha: "aaa1111", state_revision: 1 });
    let canAuto = true;
    let connected = true;
    let reloaded = 0;
    let resolveDrain!: () => void;
    const beforeReload = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDrain = resolve;
        }),
    );

    const ctrl = createHostUpdateController({
      call: async () => nextSnap,
      isConnected: () => connected,
      canAutoReload: () => canAuto,
      beforeReload,
      reloadPage: () => {
        reloaded += 1;
      },
    });

    await ctrl.bootstrap();

    // Build changes while canAutoReload is initially true -> starts async persistence drain.
    nextSnap = snap("idle", { current_version: "0.2.0", commit_sha: "bbb2222", state_revision: 1 });
    await ctrl.onReconnected();
    expect(beforeReload).toHaveBeenCalledTimes(1);
    expect(reloaded).toBe(0);

    // User opens a clarification sheet and types during the drain.
    canAuto = false;
    resolveDrain();
    await Promise.resolve();
    await Promise.resolve();

    // Auto-reload must abort and leave reloadPending true instead of wiping the reply.
    expect(reloaded).toBe(0);
    expect(ctrl.isReloadPending()).toBe(true);

    // Offline state disables manual Reload button view and blocks reloadNow().
    connected = false;
    expect(hostReloadView(ctrl.isReloadPending(), ctrl.getReloadError(), !connected)).toEqual({
      visible: true,
      message: "Host updated.",
      actionLabel: "Reload",
      disabled: true,
      error: "",
    });
    ctrl.reloadNow();
    expect(beforeReload).toHaveBeenCalledTimes(1);
    expect(reloaded).toBe(0);

    // Coming back online and closing transient input enables manual Reload and completes reload after drain.
    connected = true;
    canAuto = true;
    expect(hostReloadView(ctrl.isReloadPending(), ctrl.getReloadError(), !connected).disabled).toBe(
      false,
    );
    ctrl.reloadNow();
    expect(beforeReload).toHaveBeenCalledTimes(2);
    resolveDrain();
    await Promise.resolve();
    await Promise.resolve();
    expect(reloaded).toBe(1);
    expect(ctrl.isReloadPending()).toBe(false);
  });

  it("aborts manual reloadNow() and keeps reloadPending true when transient input appears during drain", async () => {
    let nextSnap = snap("idle", { current_version: "0.1.0", commit_sha: "aaa1111", state_revision: 1 });
    let canAuto = false;
    let reloaded = 0;
    let resolveDrain!: () => void;
    const beforeReload = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDrain = resolve;
        }),
    );

    const ctrl = createHostUpdateController({
      call: async () => nextSnap,
      isConnected: () => true,
      canAutoReload: () => canAuto,
      beforeReload,
      reloadPage: () => {
        reloaded += 1;
      },
    });

    await ctrl.bootstrap();

    // Build changes while transient input is open -> deferred with reloadPending true.
    nextSnap = snap("idle", { current_version: "0.2.0", commit_sha: "bbb2222", state_revision: 1 });
    await ctrl.onReconnected();
    expect(ctrl.isReloadPending()).toBe(true);
    expect(reloaded).toBe(0);

    // User opens HostInfo (no transient input) and taps manual Reload -> starts async drain.
    canAuto = true;
    ctrl.reloadNow();
    expect(beforeReload).toHaveBeenCalledTimes(1);
    expect(reloaded).toBe(0);

    // During the drain, user dismisses HostInfo and starts typing a clarification reply.
    canAuto = false;
    resolveDrain();
    await Promise.resolve();
    await Promise.resolve();

    // Manual reload must abort without navigating and leave reloadPending true.
    expect(reloaded).toBe(0);
    expect(ctrl.isReloadPending()).toBe(true);

    // Once transient input closes, manual Reload can run again and complete.
    canAuto = true;
    ctrl.reloadNow();
    expect(beforeReload).toHaveBeenCalledTimes(2);
    resolveDrain();
    await Promise.resolve();
    await Promise.resolve();
    expect(reloaded).toBe(1);
    expect(ctrl.isReloadPending()).toBe(false);
  });

  it("clears busy synchronously on reconnect while installHostUpdate or abortHostUpdate is in flight", async () => {
    let currentBusy: string | null = null;
    let resolveInstallRpc!: (s: UpdateStateSnapshot) => void;
    let resolveAbortRpc!: (s: UpdateStateSnapshot) => void;
    let stateSnap = snap("available", { state_revision: 1, target_version: "0.2.0" });

    const call = vi.fn(async (req: { type: string }) => {
      if (req.type === "get_update_state") return stateSnap;
      if (req.type === "install_update") {
        return new Promise<UpdateStateSnapshot>((resolve) => {
          resolveInstallRpc = resolve;
        });
      }
      if (req.type === "abort_update_install") {
        return new Promise<UpdateStateSnapshot>((resolve) => {
          resolveAbortRpc = resolve;
        });
      }
      if (req.type === "check_for_update") {
        return snap("available", { state_revision: 5, target_version: "0.2.0" });
      }
      throw new Error(`unexpected ${req.type}`);
    });

    const ctrl = createHostUpdateController({
      call,
      isConnected: () => true,
      onBusyChange: (b) => {
        currentBusy = b;
      },
    });

    await ctrl.bootstrap();

    // Start install_update (busy = "installing", commitPhase = "idle").
    const installPromise = ctrl.installHostUpdate();
    await Promise.resolve();
    expect(currentBusy).toBe("installing");

    // Reconnect invalidates the in-flight install and must clear busy synchronously.
    stateSnap = snap("ready_to_install", { state_revision: 2, target_version: "0.2.0" });
    const reconnect1 = ctrl.onReconnected();
    expect(currentBusy).toBeNull();
    await reconnect1;

    // Late settlement of the invalidated install_update RPC must not wedge busy.
    resolveInstallRpc(snap("downloading", { state_revision: 99 }));
    await installPromise;
    expect(currentBusy).toBeNull();
    expect(ctrl.getState()?.status).toBe("ready_to_install");

    // Start abort_update_install (busy = "installing", commitPhase = "idle").
    const abortPromise = ctrl.abortHostUpdate();
    expect(currentBusy).toBe("installing");

    // Reconnect invalidates the in-flight abort and must clear busy synchronously.
    stateSnap = snap("idle", { state_revision: 1 });
    const reconnect2 = ctrl.onReconnected();
    expect(currentBusy).toBeNull();
    await reconnect2;

    // Late settlement of the invalidated abort RPC must not wedge busy; subsequent actions work.
    resolveAbortRpc(snap("available", { state_revision: 99 }));
    await abortPromise;
    expect(currentBusy).toBeNull();
    expect(hostUpdateView(ctrl.getState()!, currentBusy).action?.label).toBe("Check for updates");

    await ctrl.checkForHostUpdate();
    expect(call).toHaveBeenLastCalledWith({ type: "check_for_update" });
    expect(currentBusy).toBeNull();
  });

  it("surfaces persistent reconnect fetch errors even when pre-restart snapshot was installing and clears on recovery", async () => {
    let lastError: string | null = null;
    let currentBusy: "checking" | "installing" | null = null;
    let failReconnect = true;

    const call = vi.fn(async (req: { type: string }) => {
      if (req.type === "get_update_state") {
        if (call.mock.calls.length === 1) {
          return snap("installing", { state_revision: 4, target_version: "0.2.0" });
        }
        if (failReconnect) {
          throw new Error("bridge timeout after restart");
        }
        return snap("idle", { state_revision: 1 });
      }
      throw new Error(`unexpected ${req.type}`);
    });

    const ctrl = createHostUpdateController({
      call,
      isConnected: () => true,
      onBusyChange: (b) => {
        currentBusy = b;
      },
      onError: (e) => {
        lastError = e;
      },
      reconnectMaxRetries: 0,
    });

    await ctrl.bootstrap();
    expect(ctrl.getState()?.status).toBe("installing");
    expect(hostUpdateView(ctrl.getState()!, currentBusy, lastError).error).toBe("");

    // Persistent reconnect fetch failure must be visible in hostUpdateView even while status is installing.
    await ctrl.onReconnected();
    expect(lastError).toContain("bridge timeout after restart");
    expect(hostUpdateView(ctrl.getState()!, currentBusy, lastError)).toEqual({
      version: "v0.1.0 (abc1234)",
      action: { kind: "status", label: "Installing…", disabled: true },
      secondaryAction: null,
      error: "bridge timeout after restart",
    });

    // Also verify localError surfaces for downloading, checking, and disabled views.
    expect(hostUpdateView(snap("downloading", { progress_percent: 50 }), null, lastError).error).toBe(
      "bridge timeout after restart",
    );
    expect(hostUpdateView(snap("checking"), null, lastError).error).toBe(
      "bridge timeout after restart",
    );
    expect(hostUpdateView(snap("disabled"), null, lastError).error).toBe(
      "bridge timeout after restart",
    );

    // Subsequent successful reconnect clears the error.
    failReconnect = false;
    await ctrl.onReconnected();
    expect(lastError).toBeNull();
    expect(ctrl.getState()?.status).toBe("idle");
    expect(hostUpdateView(ctrl.getState()!, currentBusy, lastError).error).toBe("");
    ctrl.dispose();
  });

  it("surfaces persistent reconnect fetch errors over a stale error snapshot and clears on recovery", async () => {
    let lastError: string | null = null;
    let currentBusy: "checking" | "installing" | null = null;
    let reconnectResult: "fail" | "fresh_error" | "idle" = "fail";

    const call = vi.fn(async (req: { type: string }) => {
      if (req.type === "get_update_state") {
        if (call.mock.calls.length === 1) {
          return snap("error", { state_revision: 3, error: "Previous update check failed" });
        }
        if (reconnectResult === "fail") {
          throw new Error("bridge timeout after restart");
        }
        if (reconnectResult === "fresh_error") {
          return snap("error", { state_revision: 4, error: "Fresh check error" });
        }
        return snap("idle", { state_revision: 5 });
      }
      throw new Error(`unexpected ${req.type}`);
    });

    const ctrl = createHostUpdateController({
      call,
      isConnected: () => true,
      onBusyChange: (b) => {
        currentBusy = b;
      },
      onError: (e) => {
        lastError = e;
      },
      reconnectMaxRetries: 0,
    });

    await ctrl.bootstrap();
    expect(ctrl.getState()?.status).toBe("error");
    expect(hostUpdateView(ctrl.getState()!, currentBusy, lastError).error).toBe(
      "Previous update check failed",
    );

    // Persistent reconnect fetch failure must take precedence over the stale snap.error.
    await ctrl.onReconnected();
    expect(lastError).toContain("bridge timeout after restart");
    expect(hostUpdateView(ctrl.getState()!, currentBusy, lastError)).toEqual({
      version: "v0.1.0 (abc1234)",
      action: { kind: "check", label: "Check for updates", disabled: false },
      secondaryAction: null,
      error: "bridge timeout after restart",
    });

    // Fresh error snapshot clears localError and displays the fresh snapshot error.
    reconnectResult = "fresh_error";
    await ctrl.onReconnected();
    expect(lastError).toBeNull();
    expect(hostUpdateView(ctrl.getState()!, currentBusy, lastError).error).toBe(
      "Fresh check error",
    );

    // Fresh idle snapshot clears all errors.
    reconnectResult = "idle";
    await ctrl.onReconnected();
    expect(lastError).toBeNull();
    expect(ctrl.getState()?.status).toBe("idle");
    expect(hostUpdateView(ctrl.getState()!, currentBusy, lastError).error).toBe("");
    ctrl.dispose();
  });

  it("serializes commit drain, lets Cancel invalidate a queued commit, and prevents duplicate Restart commits", async () => {
    const busyTransitions: (string | null)[] = [];
    let resolveDrain!: () => void;
    let drainPending = false;
    const beforeReload = vi.fn(() => {
      if (!drainPending) return;
      return new Promise<void>((resolve) => {
        resolveDrain = resolve;
      });
    });

    const call = vi.fn(async (req: { type: string }) => {
      if (req.type === "get_update_state") return snap("available", { state_revision: 1, target_version: "0.2.0" });
      if (req.type === "install_update") return snap("downloading", { state_revision: 2, target_version: "0.2.0" });
      if (req.type === "abort_update_install") return snap("available", { state_revision: 4, target_version: "0.2.0" });
      if (req.type === "commit_update_install") return snap("installing", { state_revision: 6, target_version: "0.2.0" });
      throw new Error(`unexpected ${req.type}`);
    });

    const ctrl = createHostUpdateController({
      call,
      isConnected: () => true,
      beforeReload,
      onBusyChange: (b) => busyTransitions.push(b),
    });

    await ctrl.bootstrap();
    await ctrl.installHostUpdate();
    expect(ctrl.getState()?.status).toBe("downloading");

    // Download completes -> ready_to_install starts draining and immediately marks busy.
    drainPending = true;
    busyTransitions.length = 0;
    ctrl.handleBridgeEvent({
      type: "update_state_changed",
      state: snap("ready_to_install", { state_revision: 3, target_version: "0.2.0" }),
    });
    expect(busyTransitions[0]).toBe("installing");

    // Clicking Restart while draining must not start a duplicate drain or commit.
    await ctrl.installHostUpdate();
    expect(call.mock.calls.filter(([r]) => r.type === "commit_update_install")).toHaveLength(0);

    // Clicking Cancel during drain invalidates the queued commit and aborts cleanly.
    const abortPromise = ctrl.abortHostUpdate();
    resolveDrain();
    await abortPromise;
    await new Promise((r) => setTimeout(r, 0));

    expect(call.mock.calls.filter(([r]) => r.type === "commit_update_install")).toHaveLength(0);
    expect(call.mock.calls.filter(([r]) => r.type === "abort_update_install")).toHaveLength(1);
    expect(ctrl.getState()?.status).toBe("available");
    expect(busyTransitions.at(-1)).toBeNull();

    // Re-entering ready_to_install and clicking Restart twice only sends one commit_update_install.
    ctrl.handleBridgeEvent({
      type: "update_state_changed",
      state: snap("ready_to_install", { state_revision: 5, target_version: "0.2.0" }),
    });
    const firstRestart = ctrl.installHostUpdate();
    const secondRestart = ctrl.installHostUpdate();
    resolveDrain();
    await Promise.all([firstRestart, secondRestart]);
    expect(call.mock.calls.filter(([r]) => r.type === "commit_update_install")).toHaveLength(1);
    expect(ctrl.getState()?.status).toBe("installing");
  });

  it("recovers build-change reload after a transient reconnect RPC failure and surfaces persistent errors", async () => {
    const errors: (string | null)[] = [];
    let reloaded = 0;
    let failReconnect = true;
    let canAuto = false;

    const call = vi.fn(async (req: { type: string }) => {
      if (req.type === "get_update_state") {
        if (failReconnect && call.mock.calls.length > 1) {
          throw new Error("bridge temporarily unavailable");
        }
        return snap("idle", { current_version: "0.1.0", commit_sha: "aaa1111", state_revision: 4 });
      }
      throw new Error(`unexpected ${req.type}`);
    });

    const ctrl = createHostUpdateController({
      call,
      isConnected: () => true,
      canAutoReload: () => canAuto,
      onError: (e) => errors.push(e),
      reloadPage: () => {
        reloaded += 1;
      },
      reconnectMaxRetries: 0,
    });

    await ctrl.bootstrap();
    expect(errors).toEqual([]);

    // Transient reconnect RPC failure surfaces the error instead of silently dropping it.
    await ctrl.onReconnected();
    expect(errors.at(-1)).toContain("bridge temporarily unavailable");
    expect(ctrl.isReloadPending()).toBe(false);

    // Live recovery delivers the post-reconnect snapshot with a new build -> clears error and offers reload.
    ctrl.handleUpdateSnapshot(
      snap("idle", { current_version: "0.2.0", commit_sha: "bbb2222", state_revision: 1 }),
    );
    expect(errors.at(-1)).toBeNull();
    expect(ctrl.isReloadPending()).toBe(true);
    expect(reloaded).toBe(0);
    ctrl.dispose();
  });

  it("blocks reload on persistence drain failure, surfaces the save error, and allows retrying", async () => {
    const reloadErrors: (string | null)[] = [];
    let nextSnap = snap("idle", { current_version: "0.1.0", commit_sha: "aaa1111", state_revision: 1 });
    let shouldFailSave = true;
    let reloaded = 0;

    const ctrl = createHostUpdateController({
      call: async () => nextSnap,
      isConnected: () => true,
      beforeReload: async () => {
        if (shouldFailSave) {
          throw new Error("disk full while flushing drafts");
        }
      },
      onReloadErrorChange: (err) => reloadErrors.push(err),
      reloadPage: () => {
        reloaded += 1;
      },
    });

    await ctrl.bootstrap();

    // New build triggers auto-reload, but persistence drain fails -> reload stays blocked with error.
    nextSnap = snap("disabled", { current_version: "0.2.0", commit_sha: "bbb2222", state_revision: 1 });
    await ctrl.onReconnected();
    await new Promise((r) => setTimeout(r, 0));

    expect(reloaded).toBe(0);
    expect(ctrl.isReloadPending()).toBe(true);
    expect(ctrl.getReloadError()).toContain("disk full while flushing drafts");
    expect(reloadErrors.at(-1)).toContain("disk full while flushing drafts");
    expect(hostReloadView(ctrl.isReloadPending(), ctrl.getReloadError(), false)).toEqual({
      visible: true,
      message: "Couldn't reload yet.",
      actionLabel: "Retry",
      disabled: false,
      error: "disk full while flushing drafts",
    });

    // Once persistence succeeds, retrying clears the error and completes reload.
    shouldFailSave = false;
    ctrl.reloadNow();
    await new Promise((r) => setTimeout(r, 0));

    expect(ctrl.getReloadError()).toBeNull();
    expect(ctrl.isReloadPending()).toBe(false);
    expect(reloaded).toBe(1);
  });
});

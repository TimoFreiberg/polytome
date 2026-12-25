import { test, expect, type Page } from "@playwright/test";
const turn = {
  kind: "turn",
  turn_id: "t1",
  prompt_id: "p1",
  generation: 1,
  user_prompt: { text: "What changed?" },
  pre_answer_prose: ["Checking files"],
  activity_groups: [
    {
      group_id: "g",
      kind: "read",
      label: "Read 2 files",
      items: [
        {
          tool_name: "file_read",
          tool_use_id: "1",
          input_json: { path: "a.rs" },
          summary_label: "Read a.rs",
          status: "ok",
        },
      ],
    },
  ],
  completion: { state: "completed_collapsed", duration_ms: 23000 },
  final_answer_markdown:
    "**Fixed** the file reader. <img src=x onerror=alert(1)>",
};
const session = {
  session_key: "local:a",
  session_id: "a",
  host_id: "local",
  title: "Reader",
  project_name: "atlas",
  activity: {},
  archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  warm_cache: { state: "unknown_or_cold" },
  lifecycle: "live",
};
const view = {
  session_key: "local:a",
  header: {
    active_model: "Model",
    permission_monitor: "ask",
    active_facet: "execute",
  },
  catalog: { models: [], facets: [], mcp_servers: [] },
  transcript: [turn],
  interrogatives: [],
  attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
  queued_inputs: [],
  fyi_updates: [],
};
async function host(page: Page, questions = false) {
  const requests: Record<string, unknown>[] = [];
  let emit = (event: unknown) => {};
  page.on("pageerror", (err) => {
    throw err;
  });
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      requests.push(req);
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap")
        data = {
          sessions: [session],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        };
      if (req.type === "subscribe_session")
        data = {
          ...view,
          interrogatives: questions
            ? [
                {
                  kind: "ask_user_question",
                  id: "q",
                  payload: {
                    questions: [
                      {
                        id: "a",
                        mode: "single_select",
                        question: "Pick one",
                        options: [{ label: "Blue", id: "b" }],
                      },
                      { id: "b", mode: "text", question: "Why?" },
                    ],
                  },
                },
              ]
            : [],
        };
      if (req.type === "send_prompt")
        data = {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
  await page.goto("/?pt_token=test");
  return { requests, emit: (event: unknown) => emit(event) };
}
test("real adapter renders, expands, annotates, persists and serializes", async ({
  page: p,
}) => {
  const { requests } = await host(p);
  await expect(p.locator(".duration")).toContainText("23s");
  await expect(p.locator(".markdown img")).toHaveCount(0);
  await p.locator(".duration").click();
  await expect(p.getByText("Read 2 files")).toBeVisible();
  await p.evaluate(() => window.dispatchEvent(new Event("pt-point")));
  await p.locator(".markdown strong").click();
  await p.getByLabel("Reference comment").fill("Check again");
  await p.getByRole("button", { name: "Add to draft", exact: true }).click();
  await expect(p.locator(".chip")).toContainText("Check again");
  await p.reload();
  await expect(p.locator(".chip")).toContainText("Check again");
  await p.getByTitle("Send", { exact: true }).click();
  await expect(p.locator(".chip")).toHaveCount(0);
  expect(requests.find((x) => x.type === "send_prompt")?.text).toContain(
    "Check again",
  );
});
test("restores partial interview, reviews, suppresses held Enter", async ({
  page: p,
}) => {
  const { requests } = await host(p, true);
  await p.getByText("Blue").click();
  await p.getByText("Next", { exact: true }).click();
  await p.getByLabel("Your answer").fill("Easier to read");
  await p.reload();
  await expect(p.getByLabel("Your answer")).toHaveValue("Easier to read");
  await p.getByText("Review answers").focus();
  await p.keyboard.down("Enter");
  await p.keyboard.down("Enter");
  await p.keyboard.up("Enter");
  await expect(p.getByText("Submit answers")).toBeVisible();
  expect(
    requests.filter((x) => x.type === "respond_interrogative"),
  ).toHaveLength(0);
  await p.getByText("Submit answers").click();
  await expect
    .poll(
      () => requests.filter((x) => x.type === "respond_interrogative").length,
    )
    .toBe(1);
});
test("live stream collapses at completion and surfaces diagnostics", async ({
  page: p,
}) => {
  const { emit } = await host(p);
  await expect(p.locator(".duration")).toBeVisible();
  const delta = {
    type: "session_turn_delta",
    session_key: "local:a",
    fyi_updates: [],
    queued_inputs: [],
  };
  emit({
    ...delta,
    turn: {
      ...turn,
      turn_id: "t2",
      completion: { state: "in_progress", started_at_ms: Date.now() - 4000 },
      final_answer_markdown: null,
    },
  });
  const inProgBar = p.locator('[data-turn="t2"] .duration.running');
  await expect(inProgBar).toContainText("1 tool call · Read 2 files");
  await expect(p.getByText("Checking files")).toBeVisible();
  await inProgBar.click();
  await expect(p.getByText("Checking files")).toHaveCount(0);
  emit({ ...delta, turn: { ...turn, turn_id: "t2" } });
  await expect(p.locator(".duration")).toHaveCount(2);
  await expect(p.getByText("Checking files")).toHaveCount(0);
  emit({
    type: "session_unknown_wire",
    session_key: "local:a",
    diagnostic: {
      id: "e",
      stream: "daemon_event",
      reason: "unknown_variant",
      wire_type: "future_event_v2",
      unhandled_field_paths: [],
      raw_json: "{}",
    },
  });
  await expect(
    p.getByText("Unknown daemon event message: future_event_v2"),
  ).toBeVisible();
});
test("concurrent fleet updates preserve composer and avoid resubscription", async ({
  page: p,
}) => {
  const { requests, emit } = await host(p);
  const field = p.locator("[data-composer]");
  await field.fill("Keep this draft");
  emit({
    type: "sessions_updated",
    sessions: [{ ...session, title: "After refresh" }],
    archived_recent: [],
  });
  await expect(p.locator(".session")).toContainText("After refresh");
  await expect(field).toHaveText("Keep this draft");
  expect(requests.filter((x) => x.type === "subscribe_session").length).toBe(1);
});
test("accepted prompt clears persisted draft after leaving session while preserving newer edits", async ({
  page: p,
}) => {
  const requests: Record<string, unknown>[] = [];
  let promptDelayMs = 600;
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage(async (m) => {
      const { req, id } = JSON.parse(String(m));
      requests.push(req);
      let data: unknown = { applied: true, saved: true };
      if (req.type === "get_bootstrap")
        data = {
          sessions: [
            session,
            {
              ...session,
              title: "Writer",
              session_id: "b",
              session_key: "local:b",
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        };
      if (req.type === "subscribe_session")
        data = { ...view, session_key: req.session_key };
      if (req.type === "send_prompt") {
        await new Promise((r) => setTimeout(r, promptDelayMs));
        data = {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
        ws.send(
          JSON.stringify({
            event: {
              type: "prompt_acknowledged",
              session_key: req.session_key,
              client_draft_id: req.client_draft_id,
              disposition: "accepted",
            },
          }),
        );
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
  await p.goto("/?pt_token=test");
  const edit = p.locator("[data-composer]");

  // Case 1: send in Reader, immediately switch to Writer, wait for ack, return -> draft is cleared.
  await edit.fill("Already sent");
  await p.getByTitle("Send", { exact: true }).click();
  await p.getByText("Writer", { exact: true }).first().click();
  await p.waitForTimeout(800);
  await p.getByText("Reader", { exact: true }).first().click();
  await expect(edit).toHaveText("");

  // Case 2: send in Reader, leave and return BEFORE ack arrives, type a newer draft -> newer draft is kept.
  promptDelayMs = 700;
  await edit.fill("First outgoing prompt");
  await p.getByTitle("Send", { exact: true }).click();
  await p.getByText("Writer", { exact: true }).first().click();
  await p.waitForTimeout(100);
  await p.getByText("Reader", { exact: true }).first().click();
  await edit.fill("Newer follow-up draft");
  await p.waitForTimeout(800);
  await expect(edit).toHaveText("Newer follow-up draft");
  expect(requests.filter((r) => r.type === "send_prompt").length).toBe(2);
});
test("job stream switch, refresh, and annotation bind strictly to displayed stream", async ({
  page: p,
}) => {
  const requests: Record<string, unknown>[] = [];
  let stdoutRev = 1;
  let stderrRev = 1;
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage(async (m) => {
      const { req, id } = JSON.parse(String(m));
      requests.push(req);
      let data: unknown = { applied: true, saved: true };
      if (req.type === "get_bootstrap")
        data = {
          sessions: [session],
          archived_recent: [],
          slash_commands: [
            {
              canonical: "/jobs",
              aliases: [],
              description: "Inspect jobs",
            },
          ],
          hosts: [],
        };
      if (req.type === "subscribe_session")
        data = {
          ...view,
          attached: {
            ...view.attached,
            jobs: [
              {
                handle: "a1",
                label: "Build",
                status: "running",
                job_kind: "shell",
              },
            ],
          },
        };
      if (req.type === "get_job_output") {
        if (req.stream === "stderr") {
          await new Promise((r) => setTimeout(r, 120));
          data = { content: "OUTPUT-stderr-v" + stderrRev };
        } else {
          data = { content: "OUTPUT-stdout-v" + stdoutRev };
        }
      }
      if (req.type === "send_prompt")
        data = {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
  await p.goto("/?pt_token=test");
  await p.locator("[data-composer]").fill("/jobs a1");
  await p.getByTitle("Send", { exact: true }).click();
  await expect(p.getByText("OUTPUT-stdout-v1")).toBeVisible();

  // Manual refresh updates reactive stdout in place.
  stdoutRev = 2;
  await p.getByTitle("Refresh job").click();
  await expect(p.getByText("OUTPUT-stdout-v2")).toBeVisible();

  // Switch stdout -> stderr: renders OUTPUT-stderr-v1 and attributes annotations to stderr.
  await p.getByRole("button", { name: "stdout", exact: true }).click();
  await expect(p.getByText("OUTPUT-stderr-v1")).toBeVisible();
  await expect(p.getByText("OUTPUT-stdout-v2")).toHaveCount(0);

  await p.evaluate(() => window.dispatchEvent(new Event("pt-point")));
  await p.getByText("OUTPUT-stderr-v1").click();
  await p.getByLabel("Reference comment").fill("check stderr line");
  await p.getByRole("button", { name: "Add to draft" }).click();
  await p.getByTitle("Send", { exact: true }).click();

  const sent = requests.find((r) => r.type === "send_prompt") as {
    text: string;
  };
  expect(sent.text).toContain("[Job a1 stderr L1]");
  expect(sent.text).toContain("> OUTPUT-stderr-v1");
  expect(sent.text).not.toContain("stdout");
});

test("routine system_notice markers move out of transcript into Session Info while history-loss warnings stay visible", async ({
  page: p,
}) => {
  let emit = (_event: unknown) => {};
  const toolFreeTurn = {
    kind: "turn",
    turn_id: "t2",
    user_prompt: { text: "Say hello" },
    pre_answer_prose: [],
    activity_groups: [],
    final_answer_markdown: "Hello!",
    completion: { state: "completed_collapsed", duration_ms: 1200 },
  };
  const richTranscript = [
    {
      kind: "lifecycle_marker",
      id: "history-evicted",
      marker_type: "system_notice",
      label: "Older history evicted (2 turns omitted to stay within memory limit of 20)",
      detail: {
        kind: "history_evicted",
        evicted_turns: 2,
        max_retained_turns: 20,
      },
    },
    {
      kind: "lifecycle_marker",
      id: "history-truncated",
      marker_type: "system_notice",
      label: "History truncated after 100 of 140 items (page limit 5 reached)",
      detail: {
        kind: "history_truncated",
        loaded_items: 100,
        total_items: 140,
        max_pages: 5,
      },
    },
    {
      kind: "lifecycle_marker",
      id: "m-created",
      marker_type: "system_notice",
      label: "created",
      detail: { kind: "created" },
    },
    {
      kind: "lifecycle_marker",
      id: "m-repo",
      marker_type: "system_notice",
      label: "Repository status",
      detail: { reason: "git_status", body: "Branch: main\nClean working tree" },
    },
    turn,
    {
      kind: "lifecycle_marker",
      id: "m-ref",
      marker_type: "system_notice",
      rewind_target_id: "t1",
      label: "File reference: bin/update",
      detail: { reason: "file_ref", body: "#!/usr/bin/env zsh\ncargo sweep" },
    },
    toolFreeTurn,
    {
      kind: "lifecycle_marker",
      id: "m-resume-dir",
      marker_type: "system_notice",
      rewind_target_id: "t2",
      label: "Resumed from a different directory",
      detail: {
        reason: "resumed_from_different_directory",
        slug: null,
        body: "Session project root: /Users/timo/dotfiles\nDirectory the session was resumed from: /",
      },
    },
    {
      kind: "lifecycle_marker",
      id: "m-unknown-lifecycle",
      marker_type: "system_notice",
      notice_kind: "unknown_lifecycle",
      label: "Unrecognized session lifecycle notice: migrated_v2",
      detail: { kind: "migrated_v2", text: "Session migrated", origin: "future-daemon" },
    },
    {
      kind: "lifecycle_marker",
      id: "m-malformed-notice",
      marker_type: "system_notice",
      label: "Broken reminder",
      detail: { unexpected_payload: "keep-visible" },
    },
    {
      kind: "lifecycle_marker",
      id: "m-compact",
      marker_type: "compaction",
      label: "Context compacted",
      detail: { summary: "Compacted 12 messages" },
    },
  ];
  const richView = { ...view, transcript: richTranscript };
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap")
        data = {
          sessions: [session],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        };
      if (req.type === "subscribe_session") data = richView;
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  // Non-routine markers ("Context compacted") and real history-loss warnings remain top-level in transcript.
  await expect(p.getByText("Context compacted")).toBeVisible();
  await expect(p.getByText(/Older history evicted/)).toBeVisible();
  await expect(p.getByText(/History truncated after 100 of 140/)).toBeVisible();

  // Unrecognized lifecycle kinds and malformed notice details remain visible as inspectable error cards.
  const errorCards = p.locator('[data-system-notice-error="true"]');
  await expect(errorCards).toHaveCount(2);
  const unknownLifecycleCard = errorCards.filter({
    hasText: "Unrecognized session lifecycle notice: migrated_v2",
  });
  await expect(unknownLifecycleCard).toBeVisible();
  await unknownLifecycleCard.locator("> summary").click();
  await expect(unknownLifecycleCard).toContainText('"origin": "future-daemon"');

  const malformedNoticeCard = errorCards.filter({
    hasText: "Malformed system notice: Broken reminder",
  });
  await expect(malformedNoticeCard).toBeVisible();
  await malformedNoticeCard.locator("> summary").click();
  await expect(malformedNoticeCard).toContainText('"unexpected_payload": "keep-visible"');

  // Routine system_notice markers do not appear in the transcript.
  await expect(p.getByText("Resumed from a different directory")).toHaveCount(0);
  await expect(p.getByText("File reference: bin/update")).toHaveCount(0);
  await expect(p.getByText("Repository status")).toHaveCount(0);

  // Expanding a turn with tool activity shows its tools, without any "Context ·" group.
  const turn1 = p.locator('[data-turn="t1"]');
  await turn1.locator("[data-turn-activity-toggle]").click();
  await expect(turn1.getByText("Read 2 files")).toBeVisible();
  await expect(turn1.locator("summary", { hasText: /^Context ·/ })).toHaveCount(0);

  // A tool-free turn with only a harness notice has no expandable activity.
  const turn2 = p.locator('[data-turn="t2"]');
  const turn2Toggle = turn2.locator("[data-turn-activity-toggle]");
  await expect(turn2Toggle).toBeDisabled();
  await expect(turn2Toggle).toHaveAttribute("aria-expanded", "false");
  await expect(turn2.locator(".activity")).toHaveCount(0);

  // Open Session Info to inspect routine harness-injected notices.
  await p.locator("[data-session-title-actions]").click();
  await p.locator("[data-ctx-session-info]").click();

  const infoPane = p.locator("[data-session-info-pane]");
  await expect(infoPane).toBeVisible();
  const injectedSection = infoPane.locator('[data-si-section="injected-context"]');
  await expect(injectedSection).toBeVisible();
  // Collapsed by default with count badge matching only routine notices (4, excluding history-evicted/truncated and error notices).
  await expect(injectedSection).not.toHaveAttribute("open", "");
  await expect(
    injectedSection.locator("[data-si-injected-context-count]"),
  ).toHaveText("4");

  // Expand Injected context section and verify grouping & readable bodies.
  await injectedSection.locator("> summary").click();
  await expect(injectedSection).toHaveAttribute("open", "");
  await expect(
    injectedSection.locator('[data-si-context-group="session-start"]'),
  ).toContainText("Session start");
  await expect(
    injectedSection.locator('[data-si-context-group="turn:t1"]'),
  ).toContainText("Turn 1:");
  await expect(
    injectedSection.locator('[data-si-context-group="turn:t2"]'),
  ).toContainText("Turn 2: Say hello");

  const resumedRow = injectedSection.locator(
    '[data-si-context-notice="m-resume-dir"]',
  );
  await expect(resumedRow).toBeVisible();
  await resumedRow.locator("> summary").click();
  await expect(resumedRow).toHaveAttribute("open", "");
  await expect(
    resumedRow.locator("pre", {
      hasText: "Session project root: /Users/timo/dotfiles",
    }),
  ).toBeVisible();

  // Snapshot replacement preserves expansion of both outer section and individual notice row.
  emit({
    type: "session_snapshot_replaced",
    session_key: "local:a",
    reason: "resync",
    snapshot: { ...richView, transcript: [...richTranscript] },
  });
  await expect(injectedSection).toHaveAttribute("open", "");
  await expect(resumedRow).toHaveAttribute("open", "");
  await expect(
    resumedRow.locator("pre", {
      hasText: "Session project root: /Users/timo/dotfiles",
    }),
  ).toBeVisible();
});

test("subagent pane keeps child-only routine notices inspectable while parent transcript relocates its own", async ({
  page: p,
}) => {
  const subagentJob = {
    handle: "sub-ctx",
    job_kind: "subagent",
    status: "completed",
    label: "Child worker",
    command_or_model: "claude-sonnet",
  };
  const parentView = {
    ...view,
    transcript: [
      {
        kind: "lifecycle_marker",
        id: "parent-created",
        marker_type: "system_notice",
        notice_kind: "session_lifecycle",
        label: "created",
        detail: { kind: "created", session_id: "parent-a" },
      },
      turn,
    ],
    attached: {
      ...view.attached,
      jobs: [subagentJob],
    },
  };
  const childItems = [
    {
      kind: "lifecycle_marker",
      id: "child-created",
      marker_type: "system_notice",
      notice_kind: "session_lifecycle",
      label: "Child session created",
      detail: { kind: "created", session_id: "sub-ctx-session" },
    },
    {
      kind: "turn",
      turn_id: "sub-t1",
      turn_index: 0,
      user_prompt: { text: "Inspect child work" },
      pre_answer_prose: [],
      activity_groups: [],
      final_answer_markdown: "Child task complete.",
      completion: { state: "completed_collapsed", duration_ms: 400 },
    },
  ];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [session],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        };
      } else if (req.type === "subscribe_session") {
        data = parentView;
      } else if (req.type === "get_subagent_history") {
        data = {
          handle: req.handle,
          status: "completed",
          offset: 0,
          message_count: childItems.length,
          truncated: false,
          cumulative: false,
          unchanged: false,
          items: childItems,
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  // Parent transcript relocates its own routine notice.
  await expect(p.locator(".session-main").getByText("created", { exact: true })).toHaveCount(0);

  // Open the subagent pane from the Overview popover's Finished jobs section.
  await p.getByText("Finished (1)").click();
  await p.getByRole("button", { name: /Child worker/ }).click();
  const subPane = p.locator('[data-job-pane="sub-ctx"]');
  await expect(subPane).toBeVisible();
  await expect(subPane).toContainText("Child task complete.");

  // Child-only routine notice stays visible and expandable inside the subagent pane.
  const childNotice = subPane.locator("details", { hasText: "Child session created" });
  await expect(childNotice).toBeVisible();
  await childNotice.locator("> summary").click();
  await expect(childNotice).toContainText("sub-ctx-session");
});

test("composer omits cancel checkbox, Escape cancels active turn, and ArrowUp/ArrowDown cycles prompt history without clobbering persisted draft", async ({
  page: p,
}) => {
  const calls: Array<Record<string, unknown>> = [];
  let emit = (_event: unknown) => {};
  const activeTurn = {
    ...turn,
    completion: { state: "in_progress", started_at_ms: Date.now() },
  };
  let currentTranscript: Array<Record<string, unknown>> = [activeTurn];
  const getActiveView = () => ({
    ...view,
    transcript: currentTranscript,
    queued_inputs: [{ queue_item_id: "q1", preview: "Run cargo test next" }],
  });
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      let data: unknown = { applied: true, saved: true };
      if (req.type === "get_bootstrap")
        data = {
          sessions: [
            { ...session, activity: { busy: true } },
            {
              ...session,
              session_key: "local:other",
              session_id: "other",
              title: "Other",
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        };
      if (req.type === "subscribe_session")
        data =
          req.session_key === "local:other"
            ? { ...view, session_key: "local:other", transcript: [] }
            : getActiveView();
      if (req.type === "send_prompt") {
        // Also land the sent prompt in the transcript so localSent overlaps transcriptPrompts.
        const nextTurn = {
          ...turn,
          turn_id: "t-follow",
          user_prompt: { text: req.text },
          completion: { state: "in_progress", started_at_ms: Date.now() },
        };
        currentTranscript = [...currentTranscript, nextTurn];
        data = {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
        queueMicrotask(() =>
          emit({
            type: "session_turn_delta",
            session_key: "local:a",
            turn: nextTurn,
            fyi_updates: [],
            queued_inputs: [],
          }),
        );
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  await expect(p.getByText("Run cargo test next")).toBeVisible();
  await expect(p.getByTitle("Cancel turn")).toHaveCount(0);

  const edit = p.locator("[data-composer]");
  await edit.focus();
  await p.keyboard.press("Escape");
  await expect
    .poll(() =>
      calls.find(
        (c) =>
          c.type === "cancel_turn" &&
          c.generation === 1 &&
          c.prompt_id === "p1",
      ),
    )
    .toBeTruthy();

  // Send a new prompt (which now exists in BOTH localSent and transcript), verifying zero duplicate history replay.
  await edit.fill("Follow-up prompt");
  await p.getByTitle("Send", { exact: true }).click();
  await expect(edit).toHaveText("");
  await expect(p.getByText("Follow-up prompt")).toBeVisible();

  // Create an unsent draft containing a pointed reference chip + text.
  await p.evaluate(() => window.dispatchEvent(new Event("pt-point")));
  await p.locator('[data-origin="Agent answer"] p').first().click();
  await p.getByLabel("Reference comment").fill("check reader");
  await p.getByRole("button", { name: "Add to draft" }).click();
  await p.keyboard.type("Unfinished draft");
  await expect(edit.locator(".chip")).toHaveCount(1);

  // Press ArrowUp twice -> "Follow-up prompt", then "What changed?" (no duplicate replay despite localSent overlap!).
  await p.keyboard.press("ArrowUp");
  await expect(edit).toHaveText("Follow-up prompt");
  await p.keyboard.press("ArrowUp");
  await expect(edit).toHaveText("What changed?");
  // Pressing ArrowUp at the top stays at "What changed?".
  await p.keyboard.press("ArrowUp");
  await expect(edit).toHaveText("What changed?");

  // Remounting (switching sessions) and reloading while previewing history MUST restore the unsent draft + reference chip!
  await p.locator(".session button.fill", { hasText: "Other" }).click();
  await p.locator(".session button.fill", { hasText: "Reader" }).click();
  await expect(edit.locator(".chip")).toHaveCount(1);
  await expect(edit).toContainText("Unfinished draft");

  // Preview history again and reload the whole page (restart check).
  await edit.focus();
  await p.keyboard.press("ArrowUp");
  await expect(edit).toHaveText("Follow-up prompt");
  await p.reload();
  await expect(p.locator("[data-composer] .chip")).toHaveCount(1);
  await expect(p.locator("[data-composer]")).toContainText("Unfinished draft");

  // ArrowUp -> ArrowDown back to bottom also restores chip + image + text in-place, while Up -> Enter sends text without unrelated draft images.
  const png1x1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  await p.locator('input[type="file"]').setInputFiles({
    name: "draft-shot.png",
    mimeType: "image/png",
    buffer: png1x1,
  });
  await expect(p.getByTitle("Remove image")).toHaveCount(1);

  await p.locator("[data-composer]").focus();
  await p.keyboard.press("ArrowUp");
  await expect(p.locator("[data-composer]")).toHaveText("Follow-up prompt");
  await expect(p.getByTitle("Remove image")).toHaveCount(0);
  await p.keyboard.press("ArrowDown");
  await expect(p.locator("[data-composer] .chip")).toHaveCount(1);
  await expect(p.getByTitle("Remove image")).toHaveCount(1);
  await expect(p.locator("[data-composer]")).toContainText("Unfinished draft");

  // Up -> Enter sends ONLY the recalled text with images: [].
  await p.keyboard.press("ArrowUp");
  const startCalls = calls.length;
  await p.keyboard.press("Enter");
  await expect
    .poll(() =>
      calls
        .slice(startCalls)
        .filter((c) => c.type === "send_prompt")
        .map((c) => ({ text: c.text, images: c.images })),
    )
    .toEqual([{ text: "Follow-up prompt", images: [] }]);
});

test("sidebar shift-click range selection, cooldown, per-row busy confirmation, and mass-archive", async ({
  page: p,
}) => {
  const archiveCalls: Array<{
    session_key: string;
    confirmed_active_work: boolean;
  }> = [];
  let sessionsList: Array<Record<string, unknown>> = [
    {
      ...session,
      session_key: "local:s1",
      session_id: "s1",
      title: "Alpha",
      lifecycle: "stopped",
    },
    {
      ...session,
      session_key: "local:s2",
      session_id: "s2",
      title: "Beta",
      lifecycle: "live",
      activity: { turn_in_flight: true },
      archive_risk: {
        requires_double_confirm: true,
        at_risk_items: ["active turn"],
      },
    },
    {
      ...session,
      session_key: "local:s3",
      session_id: "s3",
      title: "Gamma",
      lifecycle: "stopped",
    },
    {
      ...session,
      session_key: "local:s4",
      session_id: "s4",
      title: "Delta",
      lifecycle: "stopped",
    },
  ];
  let emit = (_event: unknown) => {};
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      let data: unknown = { applied: true, saved: true };
      if (req.type === "get_bootstrap")
        data = {
          sessions: sessionsList,
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        };
      if (req.type === "subscribe_session")
        data = { ...view, session_key: req.session_key };
      if (req.type === "archive_session") {
        archiveCalls.push({
          session_key: req.session_key,
          confirmed_active_work: !!req.confirmed_active_work,
        });
        sessionsList = sessionsList.filter(
          (s) => s.session_key !== req.session_key,
        );
        emit({
          type: "sessions_updated",
          sessions: sessionsList,
          archived_recent: [],
        });
        data = {
          accepted: true,
          archived: {
            session_key: req.session_key,
            stop_outcome: "stopped",
            undo_token: "u-" + req.session_key,
            undo_expires_at_ms: Date.now() + 10_000,
          },
          sessions: sessionsList,
          archived_recent: [],
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  // 1. Select idle Alpha .. busy Beta (2 sessions) and right-click -> Archive 2 sessions.
  await p.locator(".session button.fill", { hasText: "Alpha" }).click();
  await p
    .locator(".session button.fill", { hasText: "Beta" })
    .click({ modifiers: ["Shift"] });
  await expect(p.locator(".session.selected")).toHaveCount(2);

  await p.locator(".session", { hasText: "Beta" }).click({ button: "right" });
  await p.getByRole("menuitem", { name: "Archive 2 sessions" }).click();
  await expect(p.locator(".toast")).toContainText(
    "Stop and archive 2 sessions (1 running)?",
  );
  expect(archiveCalls.length).toBe(0);

  // 2. Immediate click (<400ms cooldown) on confirmation button is ignored.
  await p
    .getByRole("button", { name: "Stop & archive 2 sessions" })
    .click();
  expect(archiveCalls.length).toBe(0);

  // 3. Previously idle Alpha starts active work before confirmation; clicking confirm after cooldown re-arms (2 active) without archiving.
  await p.waitForTimeout(430);
  sessionsList = sessionsList.map((s) =>
    s.session_key === "local:s1"
      ? {
          ...s,
          activity: { active_job_count: 1 },
          archive_risk: {
            requires_double_confirm: true,
            at_risk_items: ["1 job"],
          },
        }
      : s,
  );
  emit({
    type: "sessions_updated",
    sessions: sessionsList,
    archived_recent: [],
  });
  await p
    .getByRole("button", { name: "Stop & archive 2 sessions" })
    .click();
  expect(archiveCalls.length).toBe(0);
  await expect(p.locator(".toast")).toContainText(
    "Stop and archive 2 sessions (2 running)?",
  );

  // 4. Now make Alpha idle again, select Alpha..Gamma (idle Alpha, busy Beta, idle Gamma), arm (1 active), wait >400ms, confirm:
  //    idle Alpha and Gamma MUST send confirmed_active_work=false while busy Beta sends confirmed_active_work=true!
  await p.getByTitle("Dismiss").click();
  sessionsList = sessionsList.map((s) =>
    s.session_key === "local:s1"
      ? {
          ...s,
          activity: {},
          archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        }
      : s,
  );
  emit({
    type: "sessions_updated",
    sessions: sessionsList,
    archived_recent: [],
  });

  await p.locator(".session button.fill", { hasText: "Alpha" }).click();
  await p
    .locator(".session button.fill", { hasText: "Gamma" })
    .click({ modifiers: ["Shift"] });
  await expect(p.locator(".session.selected")).toHaveCount(3);
  await p.locator(".session", { hasText: "Beta" }).click({ button: "right" });
  await p.getByRole("menuitem", { name: "Archive 3 sessions" }).click();
  await expect(p.locator(".toast")).toContainText(
    "Stop and archive 3 sessions (1 running)?",
  );
  await p.waitForTimeout(430);
  await p
    .getByRole("button", { name: "Stop & archive 3 sessions" })
    .click();

  await expect(p.locator(".toast")).toContainText("Archived 3 sessions");
  expect(archiveCalls).toEqual([
    { session_key: "local:s1", confirmed_active_work: false },
    { session_key: "local:s2", confirmed_active_work: true },
    { session_key: "local:s3", confirmed_active_work: false },
  ]);
  await expect(p.locator(".session")).toHaveCount(1);
  await expect(p.locator(".session")).toContainText("Delta");
});

test("REQ-029 archive: idle running daemon archives immediately with Undo, active-turn daemon confirms inline then leaves before shutdown", async ({
  page: p,
}) => {
  const archiveCalls: Array<{
    session_key: string;
    confirmed_active_work: boolean;
  }> = [];
  const undoCalls: string[] = [];
  let sessionsList: Array<Record<string, unknown>> = [
    {
      ...session,
      session_key: "local:idle",
      session_id: "idle",
      title: "Idle Daemon",
      lifecycle: "live",
    },
    {
      ...session,
      session_key: "local:active",
      session_id: "active",
      title: "Active Turn",
      lifecycle: "live",
      activity: { turn_in_flight: true },
      archive_risk: {
        requires_double_confirm: true,
        at_risk_items: ["active turn"],
      },
    },
    {
      ...session,
      session_key: "local:other",
      session_id: "other",
      title: "Other Work",
      lifecycle: "live",
    },
  ];
  let archivedList: Array<Record<string, unknown>> = [];
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap")
        data = {
          sessions: sessionsList,
          archived_recent: archivedList,
          slash_commands: [],
          hosts: [],
        };
      if (req.type === "subscribe_session")
        data = { ...view, session_key: req.session_key };
      if (req.type === "archive_session") {
        archiveCalls.push({
          session_key: req.session_key,
          confirmed_active_work: !!req.confirmed_active_work,
        });
        const target = sessionsList.find(
          (s) => s.session_key === req.session_key,
        );
        const finish = () => {
          sessionsList = sessionsList.filter(
            (s) => s.session_key !== req.session_key,
          );
          const archivedEntry = {
            undo_token: "u-" + req.session_key,
            session_key: req.session_key,
            host_id: "local",
            session_id: target?.session_id ?? req.session_key,
            project_path: "/work/atlas",
            project_name: "atlas",
            title: target?.title ?? "",
            archived_at_ms: Date.now(),
            stop_outcome: "stopped",
          };
          archivedList = [archivedEntry, ...archivedList];
          ws.send(
            JSON.stringify({
              id,
              res: {
                ok: true,
                data: {
                  accepted: true,
                  archived: archivedEntry,
                  sessions: sessionsList,
                  archived_recent: archivedList,
                },
              },
            }),
          );
        };
        // The active daemon is slow to shut down; the sidebar must not wait for it.
        if (req.session_key === "local:active") setTimeout(finish, 1500);
        else finish();
        return;
      }
      if (req.type === "undo_archive_session") {
        undoCalls.push(req.undo_token);
        const entry = archivedList.find((a) => a.undo_token === req.undo_token);
        archivedList = archivedList.filter(
          (a) => a.undo_token !== req.undo_token,
        );
        const restored = {
          ...session,
          session_key: entry?.session_key ?? "local:idle",
          session_id: entry?.session_id ?? "idle",
          title: entry?.title ?? "Idle Daemon",
          lifecycle: "stopped",
        };
        sessionsList = [restored, ...sessionsList];
        data = {
          restored_session: restored,
          sessions: sessionsList,
          archived_recent: archivedList,
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");

  // 1. An idle running daemon archives immediately on a single click and shows Undo.
  const idleRow = p.locator('[data-session-id="local:idle"]');
  await idleRow.hover();
  await idleRow.locator(".archive").click();
  await expect(idleRow).toHaveCount(0);
  expect(archiveCalls).toEqual([
    { session_key: "local:idle", confirmed_active_work: false },
  ]);
  const undoBtn = p.locator(".toast").getByRole("button", { name: "Undo" });
  await expect(undoBtn).toBeVisible();
  await undoBtn.click();
  await expect(idleRow).toHaveCount(1);
  expect(undoCalls).toEqual(["u-local:idle"]);

  // 2. An active-turn daemon turns its archive button red + shows inline risk popover
  //    clamped within the viewport, without showing a bottom toast.
  const activeRow = p.locator('[data-session-id="local:active"]');
  const activeArchiveBtn = activeRow.locator(".archive");
  await activeRow.hover();
  await activeArchiveBtn.click();
  await expect(activeArchiveBtn).toHaveClass(/is-confirming/);
  await expect(activeArchiveBtn).toHaveAttribute(
    "data-archive-confirming",
    "true",
  );
  await expect(activeArchiveBtn).toHaveAttribute(
    "aria-describedby",
    "archive-confirm-popover",
  );
  const confirmPopover = p.locator("[data-archive-confirm-popover]");
  await expect(confirmPopover).toBeVisible();
  await expect(confirmPopover).toHaveText("Stops active turn — confirm?");
  await expect(p.locator(".toast")).toHaveCount(0);
  const popBox = (await confirmPopover.boundingBox())!;
  const vp = p.viewportSize()!;
  expect(popBox.x).toBeGreaterThanOrEqual(0);
  expect(popBox.y).toBeGreaterThanOrEqual(0);
  expect(popBox.x + popBox.width).toBeLessThanOrEqual(vp.width);
  expect(popBox.y + popBox.height).toBeLessThanOrEqual(vp.height);
  expect(archiveCalls.length).toBe(1);

  // Rapid second click within 400 ms must leave the warning armed without dispatching archive.
  await activeArchiveBtn.click();
  await expect(confirmPopover).toBeVisible();
  await expect(activeRow).toHaveCount(1);
  expect(archiveCalls.length).toBe(1);

  // Escape disarms it cleanly.
  await p.keyboard.press("Escape");
  await expect(confirmPopover).toHaveCount(0);
  await expect(activeArchiveBtn).not.toHaveClass(/is-confirming/);
  await expect(activeArchiveBtn).not.toHaveAttribute("aria-describedby");

  // Re-arm and click outside to disarm.
  await activeRow.hover();
  await activeArchiveBtn.click();
  await expect(confirmPopover).toBeVisible();
  await p.locator('[data-session-id="local:other"] button.fill').click();
  await expect(confirmPopover).toHaveCount(0);
  await expect(activeArchiveBtn).not.toHaveClass(/is-confirming/);

  // 3. Re-arm, wait past the 400 ms guard, and click the red confirm button to immediately
  //    remove the row and stop+archive.
  await activeRow.hover();
  await activeArchiveBtn.click();
  await expect(confirmPopover).toBeVisible();
  await p.waitForTimeout(430);
  const activeStart = Date.now();
  await activeArchiveBtn.click();
  await expect(activeRow).toHaveCount(0);
  await expect(confirmPopover).toHaveCount(0);
  expect(Date.now() - activeStart).toBeLessThan(1000);
  expect(archiveCalls[1]).toEqual({
    session_key: "local:active",
    confirmed_active_work: true,
  });

  // The delayed RPC settling later must not resurrect the archived row.
  await p.waitForTimeout(1800);
  await expect(activeRow).toHaveCount(0);
  await expect(p.locator(".session")).toHaveCount(2);
  await expect(p.locator(".session", { hasText: "Idle Daemon" })).toHaveCount(
    1,
  );
  await expect(p.locator(".session", { hasText: "Other Work" })).toHaveCount(1);
});

test("REQ-029 archive: obsolete arm still enforces 400ms guard and sends confirmed_active_work false; cached risk + unverified shows both in popover and toast", async ({
  page: p,
}) => {
  const archiveCalls: Array<{
    session_key: string;
    confirmed_active_work: boolean;
  }> = [];
  let emit = (_event: unknown) => {};
  let sessionsList: Array<Record<string, unknown>> = [
    {
      ...session,
      session_key: "local:jobonly",
      session_id: "jobonly",
      title: "Job Only",
      lifecycle: "live",
      activity: { active_job_count: 1 },
      archive_risk: {
        requires_double_confirm: true,
        at_risk_items: ["1 running job"],
      },
    },
    {
      ...session,
      session_key: "local:stalejob",
      session_id: "stalejob",
      title: "Stale Job",
      lifecycle: "live",
      activity: { active_job_count: 1 },
      archive_risk: {
        requires_double_confirm: true,
        at_risk_items: [
          "1 running job",
          "inaccessible daemon (active work unverified)",
        ],
      },
    },
  ];
  let archivedList: Array<Record<string, unknown>> = [];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: sessionsList,
          archived_recent: archivedList,
          slash_commands: [],
          hosts: [],
        };
      }
      if (req.type === "subscribe_session") {
        data = { ...view, session_key: req.session_key };
      }
      if (req.type === "archive_session") {
        archiveCalls.push({
          session_key: req.session_key,
          confirmed_active_work: !!req.confirmed_active_work,
        });
        const target = sessionsList.find(
          (s) => s.session_key === req.session_key,
        );
        sessionsList = sessionsList.filter(
          (s) => s.session_key !== req.session_key,
        );
        const archivedEntry = {
          undo_token: "u-" + req.session_key,
          session_key: req.session_key,
          host_id: "local",
          session_id: target?.session_id ?? req.session_key,
          project_path: "/work/atlas",
          project_name: "atlas",
          title: target?.title ?? "",
          archived_at_ms: Date.now(),
          stop_outcome: "stopped",
        };
        archivedList = [archivedEntry, ...archivedList];
        data = {
          accepted: true,
          archived: archivedEntry,
          sessions: sessionsList,
          archived_recent: archivedList,
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    keys.rebind("archive", "Alt+KeyA");
  });

  // 1. Arm the job-only session via keyboard shortcut.
  await p.locator('[data-session-id="local:jobonly"]').click();
  await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await p.keyboard.press("Alt+KeyA");
  const confirmPopover = p.locator("[data-archive-confirm-popover]");
  await expect(confirmPopover).toHaveText("Stops 1 running job — confirm?");
  expect(archiveCalls).toHaveLength(0);

  // Clear the risk via a live summary update while the arm is still active.
  sessionsList = sessionsList.map((s) =>
    s.session_key === "local:jobonly"
      ? {
          ...s,
          activity: { active_job_count: 0 },
          archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        }
      : s,
  );
  emit({
    type: "sessions_updated",
    sessions: sessionsList,
    archived_recent: archivedList,
  });

  // Rapid second press within 400 ms must NOT dispatch any archive RPC.
  await p.keyboard.press("Alt+KeyA");
  expect(archiveCalls).toHaveLength(0);
  await expect(p.locator('[data-session-id="local:jobonly"]')).toHaveCount(1);

  // After 400 ms, pressing again archives with confirmed_active_work: false
  // so the backend still runs its live check instead of trusting the obsolete arm.
  await p.waitForTimeout(430);
  await p.keyboard.press("Alt+KeyA");
  await expect(p.locator('[data-session-id="local:jobonly"]')).toHaveCount(0);
  expect(archiveCalls).toEqual([
    { session_key: "local:jobonly", confirmed_active_work: false },
  ]);

  // 2. Cached concrete risk + unverified marker shows BOTH risk and uncertainty
  //    in the inline popover AND in the fallback toast (when sidebar is collapsed).
  const staleRow = p.locator('[data-session-id="local:stalejob"]');
  await staleRow.click();
  await staleRow.hover();
  await staleRow.locator(".archive").click();
  await expect(confirmPopover).toHaveText(
    "Stops 1 running job (state unverified) — confirm?",
  );
  await p.keyboard.press("Escape");
  await expect(confirmPopover).toHaveCount(0);

  // Collapse the sidebar so shortcut archive uses the toast confirmation path.
  await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await p.keyboard.press("Meta+KeyB");
  await p.keyboard.press("Alt+KeyA");
  await expect(p.locator(".toast")).toContainText(
    "Stop and archive “Stale Job”? This stops 1 running job (daemon state could not be verified).",
  );
  expect(archiveCalls).toHaveLength(1);
});

test("REQ-029 archive: dirty-only and cleared-work arms never authorize unwarned active work", async ({
  page: p,
}) => {
  const archiveCalls: Array<{
    session_key: string;
    confirmed_active_work: boolean;
  }> = [];
  let emit = (_event: unknown) => {};
  let sessionsList: Array<Record<string, unknown>> = [
    {
      ...session,
      session_key: "local:dirty-observed",
      session_id: "dirty-observed",
      title: "Dirty Observed",
      lifecycle: "live",
      activity: { active_job_count: 0 },
      archive_risk: {
        requires_double_confirm: false,
        at_risk_items: [],
      },
    },
    {
      ...session,
      session_key: "local:dirty-unobserved",
      session_id: "dirty-unobserved",
      title: "Dirty Unobserved",
      lifecycle: "live",
      activity: { active_job_count: 0 },
      archive_risk: {
        requires_double_confirm: false,
        at_risk_items: [],
      },
    },
    {
      ...session,
      session_key: "local:busy-dirty",
      session_id: "busy-dirty",
      title: "Busy Dirty",
      lifecycle: "live",
      activity: { active_job_count: 1 },
      archive_risk: {
        requires_double_confirm: true,
        at_risk_items: ["1 running job"],
      },
    },
  ];
  let archivedList: Array<Record<string, unknown>> = [];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: sessionsList,
          archived_recent: archivedList,
          slash_commands: [],
          hosts: [],
        };
      }
      if (req.type === "subscribe_session") {
        data = { ...view, session_key: req.session_key };
      }
      if (req.type === "archive_session") {
        archiveCalls.push({
          session_key: req.session_key,
          confirmed_active_work: !!req.confirmed_active_work,
        });
        if (
          req.session_key === "local:dirty-unobserved" &&
          !req.confirmed_active_work
        ) {
          const updatedSession = {
            ...sessionsList.find((s) => s.session_key === req.session_key)!,
            activity: { active_job_count: 1 },
            archive_risk: {
              requires_double_confirm: true,
              at_risk_items: ["1 running job"],
            },
          };
          sessionsList = sessionsList.map((s) =>
            s.session_key === req.session_key ? updatedSession : s,
          );
          emit({
            type: "sessions_updated",
            sessions: sessionsList,
            archived_recent: archivedList,
          });
          data = {
            accepted: false,
            reason: "active_work_unconfirmed",
            archive_risk: updatedSession.archive_risk,
            session: updatedSession,
          };
        } else {
          const target = sessionsList.find(
            (s) => s.session_key === req.session_key,
          );
          sessionsList = sessionsList.filter(
            (s) => s.session_key !== req.session_key,
          );
          const archivedEntry = {
            undo_token: "u-" + req.session_key,
            session_key: req.session_key,
            host_id: "local",
            session_id: target?.session_id ?? req.session_key,
            project_path: "/work/atlas",
            project_name: "atlas",
            title: target?.title ?? "",
            archived_at_ms: Date.now(),
            stop_outcome: "stopped",
          };
          archivedList = [archivedEntry, ...archivedList];
          data = {
            accepted: true,
            archived: archivedEntry,
            sessions: sessionsList,
            archived_recent: archivedList,
          };
        }
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  await p.evaluate(async () => {
    const keysMod = "/src/keys.ts";
    const keys = (await import(keysMod)) as typeof import("../src/keys");
    keys.rebind("archive", "Alt+KeyA");
    const bufMod = "/src/documentBuffers.ts";
    const bufs = (await import(
      bufMod
    )) as typeof import("../src/documentBuffers");
    bufs.setFileDirty("local:dirty-observed\0src/notes.ts", true);
    bufs.setFileDirty("local:dirty-unobserved\0src/draft.ts", true);
    bufs.setFileDirty("local:busy-dirty\0src/plan.ts", true);
  });

  const toast = p.locator(".toast");

  // 1. Dirty-only session armed -> UI observes a running job before second press ->
  //    second press after 400 ms updates the warning and restarts the 400 ms guard
  //    instead of dispatching archive.
  await p.locator('[data-session-id="local:dirty-observed"]').click();
  await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await p.keyboard.press("Alt+KeyA");
  await expect(toast).toContainText(
    "Archive “Dirty Observed”? This discards unsaved edits in notes.ts.",
  );
  expect(archiveCalls).toHaveLength(0);

  sessionsList = sessionsList.map((s) =>
    s.session_key === "local:dirty-observed"
      ? {
          ...s,
          activity: { active_job_count: 1 },
          archive_risk: {
            requires_double_confirm: true,
            at_risk_items: ["1 running job"],
          },
        }
      : s,
  );
  emit({
    type: "sessions_updated",
    sessions: sessionsList,
    archived_recent: archivedList,
  });

  await p.waitForTimeout(430);
  await p.keyboard.press("Alt+KeyA");
  expect(archiveCalls).toHaveLength(0);
  await expect(
    p.locator('[data-session-id="local:dirty-observed"]'),
  ).toHaveCount(1);
  await expect(toast).toContainText(
    "Stop and archive “Dirty Observed”? This stops 1 running job and discards unsaved edits in notes.ts.",
  );

  // Rapid third press within 400 ms of the updated warning is still guarded.
  await p.keyboard.press("Alt+KeyA");
  expect(archiveCalls).toHaveLength(0);

  // After 400 ms from the updated warning, confirming dispatches with confirmed_active_work: true.
  await p.waitForTimeout(430);
  await p.keyboard.press("Alt+KeyA");
  await expect(
    p.locator('[data-session-id="local:dirty-observed"]'),
  ).toHaveCount(0);
  expect(archiveCalls).toEqual([
    { session_key: "local:dirty-observed", confirmed_active_work: true },
  ]);

  // 2. Dirty-only session armed -> not-yet-observed running job on backend ->
  //    second press after 400 ms sends confirmed_active_work: false so backend
  //    rejects with ActiveWorkUnconfirmed and surfaces the work warning.
  await p.locator('[data-session-id="local:dirty-unobserved"]').click();
  await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await p.keyboard.press("Alt+KeyA");
  await expect(toast).toContainText(
    "Archive “Dirty Unobserved”? This discards unsaved edits in draft.ts.",
  );

  await p.waitForTimeout(430);
  await p.getByRole("button", { name: /Stop & archive/ }).click();
  await expect(
    p.locator('[data-session-id="local:dirty-unobserved"]'),
  ).toHaveCount(1);
  await expect(toast).toContainText(
    "Could not archive “Dirty Unobserved”. Session became active. Retry to confirm.",
  );
  expect(archiveCalls).toEqual([
    { session_key: "local:dirty-observed", confirmed_active_work: true },
    { session_key: "local:dirty-unobserved", confirmed_active_work: false },
  ]);

  // Retrying now surfaces the newly discovered running job alongside the dirty file.
  await p.locator('[data-session-id="local:dirty-unobserved"]').click();
  await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await p.keyboard.press("Alt+KeyA");
  await expect(toast).toContainText(
    "Stop and archive “Dirty Unobserved”? This stops 1 running job and discards unsaved edits in draft.ts.",
  );

  // 3. Active-work + dirty session armed -> work clears while dirty files remain ->
  //    second press after 400 ms sends confirmed_active_work: false.
  await p.locator('[data-session-id="local:busy-dirty"]').click();
  await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await p.keyboard.press("Alt+KeyA");
  await expect(toast).toContainText(
    "Stop and archive “Busy Dirty”? This stops 1 running job and discards unsaved edits in plan.ts.",
  );

  sessionsList = sessionsList.map((s) =>
    s.session_key === "local:busy-dirty"
      ? {
          ...s,
          activity: { active_job_count: 0 },
          archive_risk: {
            requires_double_confirm: false,
            at_risk_items: [],
          },
        }
      : s,
  );
  emit({
    type: "sessions_updated",
    sessions: sessionsList,
    archived_recent: archivedList,
  });

  await p.waitForTimeout(430);
  await p.getByRole("button", { name: /Stop & archive/ }).click();
  await expect(p.locator('[data-session-id="local:busy-dirty"]')).toHaveCount(
    0,
  );
  expect(archiveCalls).toEqual([
    { session_key: "local:dirty-observed", confirmed_active_work: true },
    { session_key: "local:dirty-unobserved", confirmed_active_work: false },
    { session_key: "local:busy-dirty", confirmed_active_work: false },
  ]);
});

test("REQ-029 archive: 1->0->1 job sequence and same-basename dirty file both re-arm with a fresh 400ms guard", async ({
  page: p,
}) => {
  const archiveCalls: Array<{
    session_key: string;
    confirmed_active_work: boolean;
  }> = [];
  let emit = (_event: unknown) => {};
  let sessionsList: Array<Record<string, unknown>> = [
    {
      ...session,
      session_key: "local:job-bounce",
      session_id: "job-bounce",
      title: "Job Bounce",
      lifecycle: "live",
      activity: { active_job_count: 1 },
      archive_risk: {
        requires_double_confirm: true,
        at_risk_items: ["1 running job"],
      },
    },
    {
      ...session,
      session_key: "local:same-base",
      session_id: "same-base",
      title: "Same Basename",
      lifecycle: "live",
      activity: { active_job_count: 0 },
      archive_risk: {
        requires_double_confirm: false,
        at_risk_items: [],
      },
    },
  ];
  let archivedList: Array<Record<string, unknown>> = [];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: sessionsList,
          archived_recent: archivedList,
          slash_commands: [],
          hosts: [],
        };
      }
      if (req.type === "subscribe_session") {
        data = { ...view, session_key: req.session_key };
      }
      if (req.type === "archive_session") {
        archiveCalls.push({
          session_key: req.session_key,
          confirmed_active_work: !!req.confirmed_active_work,
        });
        const target = sessionsList.find(
          (s) => s.session_key === req.session_key,
        );
        sessionsList = sessionsList.filter(
          (s) => s.session_key !== req.session_key,
        );
        const archivedEntry = {
          undo_token: "u-" + req.session_key,
          session_key: req.session_key,
          host_id: "local",
          session_id: target?.session_id ?? req.session_key,
          project_path: "/work/atlas",
          project_name: "atlas",
          title: target?.title ?? "",
          archived_at_ms: Date.now(),
          stop_outcome: "stopped",
        };
        archivedList = [archivedEntry, ...archivedList];
        data = {
          accepted: true,
          archived: archivedEntry,
          sessions: sessionsList,
          archived_recent: archivedList,
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  await p.evaluate(async () => {
    const keysMod = "/src/keys.ts";
    const keys = (await import(keysMod)) as typeof import("../src/keys");
    keys.rebind("archive", "Alt+KeyA");
    const bufMod = "/src/documentBuffers.ts";
    const bufs = (await import(
      bufMod
    )) as typeof import("../src/documentBuffers");
    bufs.setFileDirty("local:job-bounce\0src/plan.ts", true);
    bufs.setFileDirty("local:same-base\0src/index.ts", true);
  });

  const toast = p.locator(".toast");

  // 1. Arm with dirty edits + 1 running job, drop to 0 jobs, then return to 1 running job.
  //    Second press after 400 ms must re-arm with a fresh 400 ms guard instead of sending confirmed_active_work: true.
  await p.locator('[data-session-id="local:job-bounce"]').click();
  await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await p.keyboard.press("Alt+KeyA");
  await expect(toast).toContainText(
    "Stop and archive “Job Bounce”? This stops 1 running job and discards unsaved edits in plan.ts.",
  );
  expect(archiveCalls).toHaveLength(0);

  sessionsList = sessionsList.map((s) =>
    s.session_key === "local:job-bounce"
      ? {
          ...s,
          activity: { active_job_count: 0 },
          archive_risk: {
            requires_double_confirm: false,
            at_risk_items: [],
          },
        }
      : s,
  );
  emit({
    type: "sessions_updated",
    sessions: sessionsList,
    archived_recent: archivedList,
  });

  await expect(toast).toContainText(
    "Archive “Job Bounce”? This discards unsaved edits in plan.ts.",
  );
  await expect(toast).not.toContainText("1 running job");

  sessionsList = sessionsList.map((s) =>
    s.session_key === "local:job-bounce"
      ? {
          ...s,
          activity: { active_job_count: 1 },
          archive_risk: {
            requires_double_confirm: true,
            at_risk_items: ["1 running job"],
          },
        }
      : s,
  );
  emit({
    type: "sessions_updated",
    sessions: sessionsList,
    archived_recent: archivedList,
  });

  await p.waitForTimeout(430);
  await p.keyboard.press("Alt+KeyA");
  expect(archiveCalls).toHaveLength(0);
  await expect(p.locator('[data-session-id="local:job-bounce"]')).toHaveCount(
    1,
  );
  await expect(toast).toContainText(
    "Stop and archive “Job Bounce”? This stops 1 running job and discards unsaved edits in plan.ts.",
  );

  // Rapid repeat within 400 ms of the re-arm is still guarded.
  await p.keyboard.press("Alt+KeyA");
  expect(archiveCalls).toHaveLength(0);

  // Confirming after 400 ms dispatches with confirmed_active_work: true.
  await p.waitForTimeout(430);
  await p.keyboard.press("Alt+KeyA");
  await expect(p.locator('[data-session-id="local:job-bounce"]')).toHaveCount(
    0,
  );
  expect(archiveCalls).toEqual([
    { session_key: "local:job-bounce", confirmed_active_work: true },
  ]);

  // 2. Arm with src/index.ts dirty, then dirty tests/index.ts (same basename) while armed.
  //    Second press after 400 ms must re-arm with "2 unsaved files" and a fresh 400 ms guard.
  await p.locator('[data-session-id="local:same-base"]').click();
  await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await p.keyboard.press("Alt+KeyA");
  await expect(toast).toContainText(
    "Archive “Same Basename”? This discards unsaved edits in index.ts.",
  );

  await p.evaluate(async () => {
    const bufMod = "/src/documentBuffers.ts";
    const bufs = (await import(
      bufMod
    )) as typeof import("../src/documentBuffers");
    bufs.setFileDirty("local:same-base\0tests/index.ts", true);
  });

  await p.waitForTimeout(430);
  await p.keyboard.press("Alt+KeyA");
  expect(archiveCalls).toHaveLength(1);
  await expect(p.locator('[data-session-id="local:same-base"]')).toHaveCount(1);
  await expect(toast).toContainText(
    "Archive “Same Basename”? This discards 2 unsaved files.",
  );

  // Rapid repeat within 400 ms of the re-arm is still guarded.
  await p.keyboard.press("Alt+KeyA");
  expect(archiveCalls).toHaveLength(1);

  // Confirming after 400 ms dispatches with confirmed_active_work: false.
  await p.waitForTimeout(430);
  await p.keyboard.press("Alt+KeyA");
  await expect(p.locator('[data-session-id="local:same-base"]')).toHaveCount(0);
  expect(archiveCalls).toEqual([
    { session_key: "local:job-bounce", confirmed_active_work: true },
    { session_key: "local:same-base", confirmed_active_work: false },
  ]);
});

test("REQ-029 archive: continuing service narrows job consent on 1->0->1 bounce and idle popover clears when work finishes", async ({
  page: p,
}) => {
  const archiveCalls: Array<{
    session_key: string;
    confirmed_active_work: boolean;
  }> = [];
  let emit = (_event: unknown) => {};
  let sessionsList: Array<Record<string, unknown>> = [
    {
      ...session,
      session_key: "local:service-job-bounce",
      session_id: "service-job-bounce",
      title: "Service Job Bounce",
      lifecycle: "live",
      activity: { active_job_count: 1, active_service_count: 1 },
      archive_risk: {
        requires_double_confirm: true,
        at_risk_items: ["1 active service", "1 running job"],
      },
    },
    {
      ...session,
      session_key: "local:popover-clears",
      session_id: "popover-clears",
      title: "Popover Clears",
      lifecycle: "live",
      activity: { active_job_count: 1 },
      archive_risk: {
        requires_double_confirm: true,
        at_risk_items: ["1 running job"],
      },
    },
  ];
  let archivedList: Array<Record<string, unknown>> = [];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: sessionsList,
          archived_recent: archivedList,
          slash_commands: [],
          hosts: [],
        };
      }
      if (req.type === "subscribe_session") {
        data = { ...view, session_key: req.session_key };
      }
      if (req.type === "archive_session") {
        archiveCalls.push({
          session_key: req.session_key,
          confirmed_active_work: !!req.confirmed_active_work,
        });
        const target = sessionsList.find(
          (s) => s.session_key === req.session_key,
        );
        sessionsList = sessionsList.filter(
          (s) => s.session_key !== req.session_key,
        );
        const archivedEntry = {
          undo_token: "u-" + req.session_key,
          session_key: req.session_key,
          host_id: "local",
          session_id: target?.session_id ?? req.session_key,
          project_path: "/work/atlas",
          project_name: "atlas",
          title: target?.title ?? "",
          archived_at_ms: Date.now(),
          stop_outcome: "stopped",
        };
        archivedList = [archivedEntry, ...archivedList];
        data = {
          accepted: true,
          archived: archivedEntry,
          sessions: sessionsList,
          archived_recent: archivedList,
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  await p.evaluate(async () => {
    const keysMod = "/src/keys.ts";
    const keys = (await import(keysMod)) as typeof import("../src/keys");
    keys.rebind("archive", "Alt+KeyA");
    const bufMod = "/src/documentBuffers.ts";
    const bufs = (await import(
      bufMod
    )) as typeof import("../src/documentBuffers");
    bufs.setFileDirty("local:service-job-bounce\0src/plan.ts", true);
  });

  const toast = p.locator(".toast");
  const popover = p.locator("#archive-confirm-popover");

  // 1. Arm with dirty edits + 1 active service + 1 running job.
  //    Let the job end while the service continues, then start a new job before confirming.
  await p.locator('[data-session-id="local:service-job-bounce"]').click();
  await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await p.keyboard.press("Alt+KeyA");
  await expect(toast).toContainText(
    "Stop and archive “Service Job Bounce”? This stops 1 active service, 1 running job and discards unsaved edits in plan.ts.",
  );
  expect(archiveCalls).toHaveLength(0);

  // Job ends while service continues -> consent narrows to service only.
  sessionsList = sessionsList.map((s) =>
    s.session_key === "local:service-job-bounce"
      ? {
          ...s,
          activity: { active_job_count: 0, active_service_count: 1 },
          archive_risk: {
            requires_double_confirm: true,
            at_risk_items: ["1 active service"],
          },
        }
      : s,
  );
  emit({
    type: "sessions_updated",
    sessions: sessionsList,
    archived_recent: archivedList,
  });

  await expect(toast).toContainText(
    "Stop and archive “Service Job Bounce”? This stops 1 active service and discards unsaved edits in plan.ts.",
  );
  await expect(toast).not.toContainText("1 running job");

  // New job starts while service continues -> final labels match original,
  // but narrowed consent does not include the new job.
  sessionsList = sessionsList.map((s) =>
    s.session_key === "local:service-job-bounce"
      ? {
          ...s,
          activity: { active_job_count: 1, active_service_count: 1 },
          archive_risk: {
            requires_double_confirm: true,
            at_risk_items: ["1 active service", "1 running job"],
          },
        }
      : s,
  );
  emit({
    type: "sessions_updated",
    sessions: sessionsList,
    archived_recent: archivedList,
  });

  // Next press after 400 ms must re-arm with a fresh 400 ms guard instead of archiving.
  await p.waitForTimeout(430);
  await expect(toast).toContainText(
    "Stop and archive “Service Job Bounce”? This stops 1 active service and discards unsaved edits in plan.ts.",
  );
  await expect(toast).not.toContainText("1 running job");
  await p.keyboard.press("Alt+KeyA");
  expect(archiveCalls).toHaveLength(0);
  await expect(
    p.locator('[data-session-id="local:service-job-bounce"]'),
  ).toHaveCount(1);
  await expect(toast).toContainText(
    "Stop and archive “Service Job Bounce”? This stops 1 active service, 1 running job and discards unsaved edits in plan.ts.",
  );

  // Rapid repeat within 400 ms of the re-arm is still guarded.
  await p.keyboard.press("Alt+KeyA");
  expect(archiveCalls).toHaveLength(0);

  // Confirming after 400 ms dispatches with confirmed_active_work: true.
  await p.waitForTimeout(430);
  await p.keyboard.press("Alt+KeyA");
  await expect(
    p.locator('[data-session-id="local:service-job-bounce"]'),
  ).toHaveCount(0);
  expect(archiveCalls).toEqual([
    { session_key: "local:service-job-bounce", confirmed_active_work: true },
  ]);

  // 2. Arm via visible row archive button with 1 running job and no dirty edits.
  //    When the job finishes, the anchored popover disappears; returning work requires a fresh warning.
  const row = p.locator('[data-session-id="local:popover-clears"]');
  const archiveBtn = row.locator(".archive");
  await row.hover();
  await archiveBtn.click();
  await expect(popover).toBeVisible();
  await expect(popover).toHaveText("Stops 1 running job — confirm?");
  await expect(archiveBtn).toHaveClass(/is-confirming/);

  // Job finishes -> session is idle -> popover and confirming state clear.
  sessionsList = sessionsList.map((s) =>
    s.session_key === "local:popover-clears"
      ? {
          ...s,
          activity: { active_job_count: 0 },
          archive_risk: {
            requires_double_confirm: false,
            at_risk_items: [],
          },
        }
      : s,
  );
  emit({
    type: "sessions_updated",
    sessions: sessionsList,
    archived_recent: archivedList,
  });

  await expect(popover).toHaveCount(0);
  await expect(archiveBtn).not.toHaveClass(/is-confirming/);

  // Returning work requires a fresh confirmation with a fresh 400 ms guard.
  sessionsList = sessionsList.map((s) =>
    s.session_key === "local:popover-clears"
      ? {
          ...s,
          activity: { active_job_count: 1 },
          archive_risk: {
            requires_double_confirm: true,
            at_risk_items: ["1 running job"],
          },
        }
      : s,
  );
  emit({
    type: "sessions_updated",
    sessions: sessionsList,
    archived_recent: archivedList,
  });

  await row.hover();
  await archiveBtn.click();
  expect(archiveCalls).toHaveLength(1);
  await expect(popover).toBeVisible();
  await expect(popover).toHaveText("Stops 1 running job — confirm?");

  // Rapid repeat within 400 ms is guarded.
  await archiveBtn.click();
  expect(archiveCalls).toHaveLength(1);

  // Confirming after 400 ms archives with confirmed_active_work: true.
  await p.waitForTimeout(430);
  await archiveBtn.click();
  await expect(row).toHaveCount(0);
  expect(archiveCalls).toEqual([
    { session_key: "local:service-job-bounce", confirmed_active_work: true },
    { session_key: "local:popover-clears", confirmed_active_work: true },
  ]);
});

test("long shell summary clamps to one line with full hover tooltip, chip preview stays scrollable, and contextual footer popups work", async ({
  page: p,
}) => {
  const calls: Array<Record<string, unknown>> = [];
  let emit = (_event: unknown) => {};
  const longCmd =
    "ssh timos-mac-mini 'ls -la ~/src/polytoken-gui && echo \"--- TARGET FILE ---\" && tail -n 80 ~/src/polytoken-gui/.workspaces/msgboard/USER_FEEDBACK.md && cargo test --workspace --exclude pt-tauri'";
  const longQuote = Array.from(
    { length: 24 },
    (_, i) => `Line ${i + 1}: important context detail for scrollable preview`,
  ).join("\n");

  const shellTurn = {
    kind: "turn",
    turn_id: "t-shell",
    user_prompt: { text: "Check remote feedback" },
    pre_answer_prose: [],
    activity_groups: [
      {
        group_id: "g-shell",
        kind: "shell",
        label: longCmd,
        in_progress: false,
        items: [
          {
            tool_name: "shell_exec",
            tool_use_id: "sh-1",
            category: "shell",
            input_json: { command: longCmd },
            summary_label: longCmd,
            status: "ok",
            output_text: "ok",
          },
        ],
      },
    ],
    completion: { state: "completed_collapsed", duration_ms: 4000 },
    final_answer_markdown: "```\n" + longQuote + "\n```",
  };

  let curHeader: Record<string, unknown> = {
    title: "Reader",
    title_is_manual: false,
    starred: false,
    cwd: "/repo",
    project_cwd: "/repo",
    active_facet: "execute",
    active_model: "claude-opus-4-6",
    reasoning_effort: "medium",
    model_options: {},
    permission_monitor: "standard",
    notification_autodrain: false,
    current_goal: null,
    context_usage: {
      used_tokens: 32_000,
      limit_tokens: 200_000,
      effective_limit_tokens: 180_000,
      fixed_overhead_tokens: 12_000,
      usage_includes_fixed_overhead: true,
      source: "provider",
    },
  };

  const richCatalog = {
    catalog_revision: "1",
    context_clear_disabled: false,
    facets: [
      { name: "execute", description: "Implement and run tools" },
      { name: "plan", description: "Design before editing" },
    ],
    models: [
      {
        locator: "claude-opus-4-6",
        provider: "anthropic",
        reasoning_efforts: ["low", "medium", "high"],
      },
      {
        locator: "gpt-5.4",
        provider: "openai",
        reasoning_efforts: ["medium", "high"],
      },
    ],
    model_groups: [],
    skills: [],
    subagents: [],
    mcp_servers: [
      {
        name: "github",
        state: "connected",
        enabled: true,
        tool_count: 14,
      },
    ],
    plugins: [],
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      let data: unknown = { applied: true, saved: true };
      if (req.type === "get_bootstrap")
        data = {
          sessions: [session],
          archived_recent: [],
          slash_commands: [
            { canonical: "/goal", aliases: [], description: "Set goal" },
          ],
          hosts: [],
        };
      if (req.type === "subscribe_session")
        data = {
          ...view,
          header: curHeader,
          catalog: richCatalog,
          transcript: [shellTurn],
        };
      if (req.type === "set_facet") {
        curHeader = { ...curHeader, active_facet: req.facet };
        queueMicrotask(() =>
          emit({
            type: "session_header_updated",
            session_key: "local:a",
            header: curHeader,
          }),
        );
      }
      if (req.type === "set_model") {
        curHeader = {
          ...curHeader,
          active_model: req.model,
          reasoning_effort: req.reasoning_effort,
        };
        queueMicrotask(() =>
          emit({
            type: "session_header_updated",
            session_key: "local:a",
            header: curHeader,
          }),
        );
      }
      if (req.type === "set_permission_monitor") {
        curHeader = { ...curHeader, permission_monitor: req.mode };
        queueMicrotask(() =>
          emit({
            type: "session_header_updated",
            session_key: "local:a",
            header: curHeader,
          }),
        );
      }
      if (req.type === "goal_control") {
        if (req.action.kind === "set") {
          curHeader = {
            ...curHeader,
            current_goal: {
              lifecycle: "active",
              text: req.action.text,
              continuations_used: 0,
              continuations_max: 5,
            },
          };
        } else if (req.action.kind === "pause") {
          curHeader = {
            ...curHeader,
            current_goal: {
              ...(curHeader.current_goal as Record<string, unknown>),
              lifecycle: "paused",
            },
          };
        } else if (req.action.kind === "clear") {
          curHeader = { ...curHeader, current_goal: null };
        }
        queueMicrotask(() =>
          emit({
            type: "session_header_updated",
            session_key: "local:a",
            header: curHeader,
          }),
        );
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");

  // 1. Long shell summary is clamped to a single line and shows full command on hover.
  await p.locator(".duration").click();
  const groupSummary = p.locator("details.group > summary.tool-summary");
  await expect(groupSummary).toBeVisible();
  const box = await groupSummary.boundingBox();
  expect(box!.height).toBeLessThan(36);
  await groupSummary.hover();
  await expect(p.locator("[data-summary-tooltip]")).toContainText(
    "cargo test --workspace --exclude pt-tauri",
  );

  // 2. Point at the 24-line code block to create a chip, hover chip, then move pointer into .preview and scroll it.
  await p.evaluate(() => window.dispatchEvent(new Event("pt-point")));
  await p.locator('[data-origin="Agent answer"] pre').click();
  await p.getByLabel("Reference comment").fill("scroll check");
  await p.getByRole("button", { name: "Add to draft" }).click();

  const chipBtn = p.locator(".chip button").first();
  await chipBtn.hover();
  const preview = p.locator("pre.preview");
  await expect(preview).toBeVisible();
  // Move pointer directly into .preview — it must remain mounted and scrollable!
  await preview.hover();
  await p.waitForTimeout(240);
  await expect(preview).toBeVisible();
  const scrolled = await preview.evaluate((node) => {
    node.scrollTop = 80;
    return node.scrollTop;
  });
  expect(scrolled).toBeGreaterThan(0);

  // 3. Contextual footer popups: Facet, Model+Effort, Permission Mode, Goal (paragraph textarea), Context Window (with breakdown & click-twice compact), and MCP + Advanced.
  await p.locator('[data-popup-trigger="facet"]').click();
  await p
    .locator('[data-session-popup="facet"] .pop-item', { hasText: "plan" })
    .click();
  await expect(p.locator('[data-popup-trigger="facet"]')).toHaveText("plan");

  await p.locator('[data-popup-trigger="model"]').click();
  await p
    .locator('[data-session-popup="model"] [data-effort-option="high"]')
    .click();
  await expect(p.locator('[data-popup-trigger="model"]')).toContainText("high");
  await p.locator('[data-popup-trigger="model"]').click();
  await p
    .locator('[data-session-popup="model"] .pop-item', { hasText: "gpt-5.4" })
    .click();
  await expect(p.locator('[data-popup-trigger="model"]')).toContainText(
    "gpt-5.4",
  );

  await p.locator('[data-popup-trigger="permissions"]').click();
  await p
    .locator('[data-session-popup="permissions"] .pop-item', {
      hasText: "Bypass",
    })
    .first()
    .click();
  await expect(p.locator('[data-popup-trigger="permissions"]')).toHaveText(
    "Bypass",
  );

  // Goal button is removed from GUI; /goal slash command opens the goal popup.
  await expect(p.locator('[data-popup-trigger="goal"]')).toHaveCount(0);
  await p.locator("[data-composer]").fill("/goal");
  await p.locator("[data-composer]").press("Enter");
  const goalArea = p.getByLabel("Goal description");
  await expect(goalArea).toHaveAttribute("rows", "5");
  await goalArea.fill(
    "Finish refactoring the remote shell multiplexer.\nVerify all integration tests pass before stopping.",
  );
  await p.getByRole("button", { name: "Set goal" }).click();
  await p.locator("[data-composer]").fill("/goal");
  await p.locator("[data-composer]").press("Enter");
  await expect(p.getByLabel("Goal description")).toHaveValue(
    /Finish refactoring/,
  );
  await p.getByRole("button", { name: "Pause" }).click();

  // Context window popup shows authoritative System & tools + Conversation breakdown and click-twice Compact gate.
  await expect(p.locator('[data-popup-trigger="context"]')).toContainText(
    "82% left",
  );
  await p.locator('[data-popup-trigger="context"]').click();
  const ctxPop = p.locator('[data-session-popup="context"]');
  await expect(ctxPop).toContainText("32,000 / 180,000 tokens");
  await expect(ctxPop).toContainText("System & tools");
  await expect(ctxPop).toContainText("12,000");
  await expect(ctxPop).toContainText("Conversation");
  await expect(ctxPop).toContainText("20,000");
  await expect(ctxPop).toContainText("Output reserve");
  await ctxPop.getByLabel("Compact instructions").fill("Keep architecture decisions");
  const compactBtn = ctxPop.locator("[data-compact-btn]");
  await compactBtn.click();
  await expect(compactBtn).toHaveText("Confirm compact");
  await compactBtn.click();
  expect(
    calls.some(
      (c) =>
        c.type === "compact_context" &&
        c.instructions === "Keep architecture decisions",
    ),
  ).toBe(true);

  // When fixed_overhead_tokens is null, the breakdown is omitted (zero guessing).
  curHeader = {
    ...curHeader,
    context_usage: {
      used_tokens: 45_000,
      limit_tokens: 200_000,
      source: "estimate",
    },
  };
  emit({
    type: "session_header_updated",
    session_key: "local:a",
    header: curHeader,
  });
  await p.locator('[data-popup-trigger="context"]').click();
  await expect(ctxPop).toContainText("45,000 / 200,000 tokens");
  await expect(ctxPop.getByText("System & tools")).toHaveCount(0);

  // Session Info tab hosts MCP servers and keeps advanced daemon controls tucked behind Advanced.
  await p.locator("[data-session-title-actions]").click();
  await p.locator("[data-ctx-session-info]").click();
  const infoPane = p.locator("[data-session-info-pane]");
  await expect(infoPane).toContainText("github");
  const advanced = infoPane.locator("[data-session-advanced]");
  await expect(advanced).not.toHaveAttribute("open", "");
  await advanced.locator("> summary").click();
  await expect(advanced.getByText("Notification autodrain")).toBeVisible();
  await expect(advanced.getByLabel("Permission monitor")).toHaveCount(0);
});

test("diff +/- colors, single pinned FYI banner, external browser links, Option+Arrow in composer, popup hotkeys + keyboard nav, and popup RPC instance isolation", async ({
  page: p,
}) => {
  const calls: Array<Record<string, unknown>> = [];
  let emit = (_event: unknown) => {};
  let delayNextFacet: (() => void) | null = null;
  let curHeader = {
    ...view.header,
    active_facet: "execute",
    active_model: "anthropic/claude-sonnet-4-5",
    reasoning_effort: null as string | null,
    permission_monitor: "bypass_plus",
    notification_autodrain: true,
    current_goal: null as { lifecycle: string; text: string } | null,
  };
  let curCatalog = {
    ...view.catalog,
    facets: [
      { name: "execute", description: "Implement changes" },
      { name: "plan", description: "Plan before editing" },
      { name: "review", description: "Audit changes" },
    ],
    models: [
      {
        locator: "anthropic/claude-sonnet-4-5",
        provider: "anthropic",
        reasoning_efforts: ["low", "high"],
      },
      {
        locator: "openai/gpt-5.4",
        provider: "openai",
        reasoning_efforts: ["medium", "high"],
      },
    ],
    mcp_servers: [
      {
        name: "github",
        state: "connected",
        enabled: true,
        tool_count: 14,
      },
    ],
  };

  const editTurn = {
    kind: "turn",
    turn_id: "t-edit",
    prompt_id: "p-edit",
    generation: 3,
    user_prompt: { text: "Update watcher_state.json" },
    pre_answer_prose: [],
    activity_groups: [
      {
        group_id: "g-edit",
        kind: "edit",
        label: "Edit watcher_state.json",
        metric: "+19 -0",
        in_progress: false,
        items: [
          {
            tool_name: "file_edit_search_replace",
            tool_use_id: "edit-1",
            category: "edit",
            summary_label: "watcher_state.json",
            status: "ok",
            input_json: { path: "watcher_state.json" },
          },
        ],
      },
    ],
    completion: { state: "completed_collapsed", duration_ms: 4000 },
    final_answer_markdown:
      "See [Client Protocol](https://docs.polytoken.dev/reference/client-protocol/) for details.",
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      const reply = (data: unknown = { applied: true, saved: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        reply({
          sessions: [session],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({
          ...view,
          header: curHeader,
          catalog: curCatalog,
          fyi_updates: [
            "Old update 1",
            "Old update 2",
            "Pinned latest update",
          ],
          transcript: [editTurn],
        });
        return;
      }
      if (req.type === "set_facet") {
        const finish = () => {
          curHeader = { ...curHeader, active_facet: req.facet };
          reply({ applied: true, header: curHeader });
          queueMicrotask(() =>
            emit({
              type: "session_header_updated",
              session_key: "local:a",
              header: curHeader,
            }),
          );
        };
        if (delayNextFacet) {
          const prev = delayNextFacet;
          delayNextFacet = () => {
            prev();
            finish();
          };
        } else {
          finish();
        }
        return;
      }
      if (req.type === "set_model") {
        curHeader = {
          ...curHeader,
          active_model: req.model,
          reasoning_effort: req.reasoning_effort ?? null,
        };
        reply({ applied: true, header: curHeader });
        queueMicrotask(() =>
          emit({
            type: "session_header_updated",
            session_key: "local:a",
            header: curHeader,
          }),
        );
        return;
      }
      if (req.type === "set_permission_monitor") {
        curHeader = { ...curHeader, permission_monitor: req.mode };
        reply({ applied: true, header: curHeader });
        queueMicrotask(() =>
          emit({
            type: "session_header_updated",
            session_key: "local:a",
            header: curHeader,
          }),
        );
        return;
      }
      if (req.type === "mcp_control") {
        curCatalog = {
          ...curCatalog,
          mcp_servers: curCatalog.mcp_servers.map((s) =>
            s.name === req.server_name
              ? {
                  ...s,
                  enabled: req.action === "enable",
                  state: req.action === "enable" ? "connected" : "disabled",
                }
              : s,
          ),
        };
        reply({
          server_name: req.server_name,
          state: req.action === "enable" ? "connected" : "disabled",
          enabled: req.action === "enable",
          catalog: curCatalog,
        });
        queueMicrotask(() =>
          emit({
            type: "session_catalog_updated",
            session_key: "local:a",
            catalog: curCatalog,
          }),
        );
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");

  // 1. Single pinned FYI banner above transcript replaces previous blurbs instead of stacking.
  const fyi = p.locator("[data-fyi-banner]");
  await expect(fyi).toHaveCount(1);
  await expect(fyi).toHaveText("Pinned latest update");
  emit({
    type: "session_turn_delta",
    session_key: "local:a",
    turn: editTurn,
    fyi_updates: [
      "Old update 1",
      "Old update 2",
      "Pinned latest update",
      "Replacement FYI blurb",
    ],
    queued_inputs: [],
  });
  await expect(fyi).toHaveCount(1);
  await expect(fyi).toHaveText("Replacement FYI blurb");

  // 2. Expand turn -> diff +19 is green (.diff-add) and -0 is red (.diff-del).
  await p.locator(".duration").click();
  await expect(p.locator(".group .diff-add")).toHaveText("+19");
  await expect(p.locator(".group .diff-del")).toHaveText("-0");

  // 3. Clicking Markdown external link calls open_external_url instead of navigating WebView.
  const urlBefore = p.url();
  await p.getByRole("link", { name: "Client Protocol" }).click();
  await expect
    .poll(() =>
      calls.find(
        (c) =>
          c.type === "open_external_url" &&
          c.url === "https://docs.polytoken.dev/reference/client-protocol/",
      ),
    )
    .toBeTruthy();
  expect(p.url()).toBe(urlBefore);

  // 4. Option+Arrow inside composer is NOT swallowed/preventDefaulted by global Shell key handlers.
  const composer = p.locator("[data-composer]");
  await composer.focus();
  const altArrowPrevented = await composer.evaluate((el) => {
    const evLeft = new KeyboardEvent("keydown", {
      key: "ArrowLeft",
      code: "ArrowLeft",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    const evRight = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      code: "ArrowRight",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(evLeft);
    el.dispatchEvent(evRight);
    return evLeft.defaultPrevented || evRight.defaultPrevented;
  });
  expect(altArrowPrevented).toBe(false);

  // 5. Hydrated bypass_plus permission mode shows Bypass+ and clicking Standard sends set_permission_monitor.
  await expect(p.locator('[data-popup-trigger="permissions"]')).toHaveText(
    "Bypass+",
  );
  await p.locator('[data-popup-trigger="permissions"]').click();
  await p
    .locator('[data-session-popup="permissions"] .pop-item', {
      hasText: "Standard",
    })
    .click();
  await expect
    .poll(() =>
      calls.some(
        (c) => c.type === "set_permission_monitor" && c.mode === "standard",
      ),
    )
    .toBe(true);
  await expect(p.locator('[data-popup-trigger="permissions"]')).toHaveText(
    "Standard",
  );

  // 6. Hotkeys & full keyboard navigation for Facet, Model (+ Effort), and MCP popups, returning focus to composer!
  // Facet via Meta+Shift+F -> ArrowDown -> Enter -> selects "plan" and returns focus to [data-composer].
  await p.keyboard.press("Meta+Shift+KeyF");
  await expect(p.locator('[data-session-popup="facet"]')).toBeVisible();
  await p.keyboard.press("ArrowDown");
  await p.keyboard.press("Enter");
  await expect(p.locator('[data-popup-trigger="facet"]')).toHaveText("plan");
  await expect(composer).toBeFocused();

  // Model via Meta+Shift+M -> ArrowRight focuses inline "low" effort -> Enter selects "low" -> re-open -> ArrowDown (focus row 0) + ArrowDown (row 1) + Enter selects "openai/gpt-5.4" and returns focus to [data-composer].
  await p.keyboard.press("Meta+Shift+KeyM");
  await expect(p.locator('[data-session-popup="model"]')).toBeVisible();
  await p.keyboard.press("ArrowRight");
  await p.keyboard.press("Enter");
  await expect(p.locator('[data-popup-trigger="model"]')).toContainText("low");
  await p.keyboard.press("Meta+Shift+KeyM");
  await expect(p.locator('[data-session-popup="model"]')).toBeVisible();
  await p.keyboard.press("ArrowDown");
  await p.keyboard.press("ArrowDown");
  await p.keyboard.press("Enter");
  await expect(p.locator('[data-popup-trigger="model"]')).toContainText(
    "openai/gpt-5.4",
  );
  await expect(composer).toBeFocused();

  // Session Info tab via Meta+Shift+S -> displays github MCP server -> toggle Disable/Enable -> close tab.
  await p.keyboard.press("Meta+Shift+KeyS");
  const infoPane = p.locator("[data-session-info-pane]");
  await expect(infoPane).toBeVisible();
  const ghToggle = infoPane.locator('[data-mcp-primary="github"]');
  await expect(ghToggle).toHaveText("Disable");
  await ghToggle.click();
  await expect(ghToggle).toHaveText("Enable");
  await p.locator('[data-tab-close="session_info"]').click();
  await expect(infoPane).toHaveCount(0);
  await composer.focus();
  await expect(composer).toBeFocused();

  // Also verify mouse-click opening Facet popup supports ArrowDown + Enter keyboard navigation!
  await p.locator('[data-popup-trigger="facet"]').click();
  await expect(p.locator('[data-session-popup="facet"]')).toBeVisible();
  await p.keyboard.press("ArrowDown");
  await p.keyboard.press("Enter");
  await expect(p.locator('[data-popup-trigger="facet"]')).toHaveText("review");
  await expect(composer).toBeFocused();

  // 7. Popup instance isolation: a delayed facet RPC resolving after opening Goal popup must NOT close the Goal draft!
  let releaseDelayedFacet = () => {};
  delayNextFacet = () => {};
  const facetPromise = new Promise<void>((resolve) => {
    releaseDelayedFacet = () => {
      const fn = delayNextFacet;
      delayNextFacet = null;
      fn?.();
      resolve();
    };
  });
  await p.locator('[data-popup-trigger="facet"]').click();
  await p
    .locator('[data-session-popup="facet"] .pop-item', { hasText: "execute" })
    .click();
  // While set_facet is still in flight, open Goal popup via /goal event and type a draft!
  await p.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("pt-session-popup", {
        detail: { session_key: "local:a", kind: "goal" },
      }),
    );
  });
  const goalArea = p.getByLabel("Goal description");
  await goalArea.fill("Keep this goal draft open while facet RPC resolves");
  releaseDelayedFacet();
  await facetPromise;
  await expect(p.locator('[data-popup-trigger="facet"]')).toHaveText("execute");
  await expect(p.locator('[data-session-popup="goal"]')).toBeVisible();
  await expect(goalArea).toHaveValue(
    "Keep this goal draft open while facet RPC resolves",
  );
  await expect(goalArea).toHaveAttribute("placeholder", "Set a goal…");
  await p.keyboard.press("Escape");

  // 8. Right sidebar displays Polytoken session_id and copies it on click.
  const copySidBtn = p.locator("[data-copy-session-id]");
  await expect(copySidBtn).toContainText("a");
  await copySidBtn.click();
  await expect(copySidBtn).toContainText("Copied");
});

test("REQ-008 reading, folding, copy, granular point-jump, scroll restore, and find-in-conversation", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.addInitScript(() => {
    (window as unknown as { __copiedText?: string }).__copiedText = "";
    const clip = navigator.clipboard;
    if (clip) {
      Object.defineProperty(clip, "writeText", {
        configurable: true,
        value: async (t: string) => {
          (window as unknown as { __copiedText?: string }).__copiedText = t;
        },
      });
    } else {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (t: string) => {
            (window as unknown as { __copiedText?: string }).__copiedText = t;
          },
        },
      });
    }
  });

  const now = Date.now();
  const longPrompt =
    "Investigate every edge case in the transcript folding pipeline:\n" +
    Array.from(
      { length: 14 },
      (_, i) =>
        `Requirement line ${i + 1}: keep ordinary prompts open while folding very long multi-line briefs cleanly.`,
    ).join("\n");
  const richMarkdown = [
    "Summary of changes:",
    "",
    "- Top item",
    "  - Nested item alpha",
    "  - Nested item beta",
    "",
    "```rust",
    "fn compute() {",
    "    let x = 42;",
    "    println!(\"{x}\");",
    "}",
    "```",
    "",
    ...Array.from(
      { length: 40 },
      (_, i) =>
        `\nParagraph ${i + 1}: Detailed architectural prose line for scroll and point-jump verification.`,
    ),
  ].join("\n");

  const turnRich = {
    kind: "turn",
    turn_id: "t-rich",
    prompt_id: "p-rich",
    generation: 1,
    started_at_ms: now - 180_000,
    ended_at_ms: now - 160_000,
    user_prompt: { text: longPrompt },
    pre_answer_prose: ["Inspecting target module"],
    activity_groups: [
      {
        group_id: "g-rich",
        kind: "read",
        label: "Read 1 file",
        items: [
          {
            tool_name: "file_read",
            tool_use_id: "tu-deep",
            input_json: { path: "src/deep_target.rs" },
            output_text: "needle_inside_folded_tool_output = true;",
            summary_label: "Read src/deep_target.rs",
            status: "ok",
          },
        ],
      },
    ],
    completion: { state: "completed_collapsed", duration_ms: 19000 },
    final_answer_markdown: richMarkdown,
  };

  const turnFailed = {
    kind: "turn",
    turn_id: "t-fail",
    prompt_id: "p-fail",
    generation: 2,
    started_at_ms: now - 90_000,
    ended_at_ms: now - 85_000,
    user_prompt: { text: "Run flaky deploy" },
    pre_answer_prose: ["Intermediate progress before failure"],
    activity_groups: [
      {
        group_id: "g-fail",
        kind: "command",
        label: "1 command",
        items: [
          {
            tool_name: "shell_exec",
            tool_use_id: "tu-fail",
            input_json: { command: "deploy --prod" },
            summary_label: "$ deploy --prod",
            status: "error",
          },
        ],
      },
    ],
    completion: {
      state: "failed",
      error_message: "upstream_rate_limit",
    },
    final_answer_markdown: null,
  };

  const turnCancelled = {
    kind: "turn",
    turn_id: "t-cancel",
    prompt_id: "p-cancel",
    generation: 3,
    started_at_ms: now - 45_000,
    ended_at_ms: now - 42_000,
    user_prompt: { text: "Cancel me mid-flight" },
    pre_answer_prose: ["Starting cancelled work"],
    activity_groups: [],
    completion: { state: "cancelled" },
    final_answer_markdown: null,
  };

  const sessA = {
    ...session,
    session_key: "local:a",
    session_id: "a",
    title: "Session Alpha",
  };
  const sessB = {
    ...session,
    session_key: "local:b",
    session_id: "b",
    title: "Session Beta",
  };

  let viewATranscript: unknown[] = [turnRich, turnFailed, turnCancelled];
  let emit = (_ev: unknown) => {};

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [sessA, sessB],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        if (req.session_key === "local:b") {
          reply({
            ...view,
            session_key: "local:b",
            transcript: [{ ...turn, turn_id: "tb-1" }],
          });
        } else {
          reply({
            ...view,
            session_key: "local:a",
            transcript: viewATranscript,
          });
        }
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");

  // 1. Failed & cancelled turns fold intermediate prose/tools behind .duration.terminal-error with Diagnostics disclosure.
  const failBtn = p.locator('[data-turn="t-fail"] .duration.terminal-error');
  await expect(failBtn).toContainText("Turn failed · upstream_rate_limit");
  await expect(
    p.getByText("Intermediate progress before failure"),
  ).toHaveCount(0);
  await expect(p.getByText('"state": "failed"')).toHaveCount(0);
  await failBtn.click();
  await expect(
    p.getByText("Intermediate progress before failure"),
  ).toBeVisible();
  await expect(
    p.locator('[data-turn="t-fail"] [data-diagnostic-details]'),
  ).toBeVisible();
  await failBtn.click();

  const cancelBtn = p.locator(
    '[data-turn="t-cancel"] .duration.terminal-cancelled',
  );
  await expect(cancelBtn).toContainText("Turn cancelled");
  await expect(p.getByText("Starting cancelled work")).toHaveCount(0);

  // 2. Live peek during in_progress still auto-collapses on completion, while post-completion expansion survives snapshot replacement.
  emit({
    type: "session_turn_delta",
    session_key: "local:a",
    fyi_updates: [],
    queued_inputs: [],
    turn: {
      ...turn,
      turn_id: "t-live",
      completion: { state: "in_progress", started_at_ms: Date.now() - 3000 },
      final_answer_markdown: null,
    },
  });
  const liveBar = p.locator('[data-turn="t-live"] .duration.running');
  await expect(liveBar).toHaveAttribute("aria-expanded", "true");
  const liveToolSummary = p
    .locator('[data-turn="t-live"] .activity summary')
    .first();
  await liveToolSummary.click();
  await liveToolSummary.click();
  emit({
    type: "session_turn_delta",
    session_key: "local:a",
    fyi_updates: [],
    queued_inputs: [],
    turn: {
      ...turn,
      turn_id: "t-live",
      completion: { state: "completed_collapsed", duration_ms: 4000 },
    },
  });
  await expect(p.locator('[data-turn="t-live"] .activity')).toHaveCount(0);
  // Expand post-completion and emit session_snapshot_replaced -> stays open!
  await p.locator('[data-turn="t-live"] .duration').click();
  await expect(p.locator('[data-turn="t-live"] .activity')).toBeVisible();
  viewATranscript = [
    turnRich,
    turnFailed,
    turnCancelled,
    {
      ...turn,
      turn_id: "t-live",
      completion: { state: "completed_collapsed", duration_ms: 4000 },
    },
  ];
  emit({
    type: "session_snapshot_replaced",
    view: {
      ...view,
      session_key: "local:a",
      transcript: viewATranscript,
    },
  });
  await expect(p.locator('[data-turn="t-live"] .activity')).toBeVisible();

  // 3. Very long prompt folds while ordinary prompt ("Run flaky deploy") stays unfolded; Copy prompt/answer/code & timestamps.
  const promptToggle = p.locator('[data-turn="t-rich"] .prompt-toggle');
  await expect(promptToggle).toHaveAttribute("aria-label", "Expand prompt");
  await expect(promptToggle).toHaveAttribute("aria-expanded", "false");
  await expect(promptToggle).toHaveText("");
  await expect(
    p.locator('[data-turn="t-fail"] .prompt-toggle'),
  ).toHaveCount(0);
  await expect(
    p.locator('[data-turn="t-rich"] .msg-time').first(),
  ).toBeVisible();

  await p.locator('[data-turn="t-rich"] [data-copy-kind="prompt"]').click();
  expect(
    await p.evaluate(
      () => (window as unknown as { __copiedText?: string }).__copiedText,
    ),
  ).toBe(longPrompt);

  await p.locator('[data-turn="t-rich"] [data-copy-kind="answer"]').click();
  const copiedMd = await p.evaluate(
    () => (window as unknown as { __copiedText?: string }).__copiedText,
  );
  expect(copiedMd).toBe(richMarkdown);
  expect(copiedMd).toContain("  - Nested item alpha");

  await p.locator('[data-turn="t-rich"] [data-copy-code]').first().click();
  const copiedCode = await p.evaluate(
    () => (window as unknown as { __copiedText?: string }).__copiedText,
  );
  expect(copiedCode).toBe(
    'fn compute() {\n    let x = 42;\n    println!("{x}");\n}',
  );
  expect(copiedCode).not.toContain("```");

  // 4. DOM stability: open nested <details> and active text selection in t-rich survive appending a new turn!
  await p.locator('[data-turn="t-rich"] .duration').click();
  const deepDetails = p
    .locator('[data-turn="t-rich"] .activity details')
    .first();
  await deepDetails.locator("summary").first().click();
  await expect(deepDetails).toHaveJSProperty("open", true);
  await p.evaluate(() => {
    const pEl = Array.from(
      document.querySelectorAll('[data-turn="t-rich"] .markdown p'),
    ).find((el) => el.textContent?.includes("Paragraph 2:"));
    if (!pEl || !pEl.firstChild) throw new Error("missing Paragraph 2");
    const r = document.createRange();
    r.setStart(pEl.firstChild, 0);
    r.setEnd(pEl.firstChild, 11);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  });
  emit({
    type: "session_turn_delta",
    session_key: "local:a",
    fyi_updates: [],
    queued_inputs: [],
    turn: { ...turn, turn_id: "t-appended" },
  });
  await expect(p.locator('[data-turn="t-appended"]')).toBeVisible();
  await expect(deepDetails).toHaveJSProperty("open", true);
  expect(await p.evaluate(() => window.getSelection()?.toString())).toBe(
    "Paragraph 2",
  );

  // 5. Granular Point & Refer jump: chip to tool inside collapsed Worked + chip to Paragraph 2 of 40-paragraph answer.
  await p.evaluate(() => window.dispatchEvent(new Event("pt-point")));
  await p
    .locator('[data-turn="t-rich"] .activity summary')
    .first()
    .click();
  await p.getByRole("button", { name: "Add to draft", exact: true }).click();
  // Collapse Worked so chip 1 must auto-reveal it!
  await p.locator('[data-turn="t-rich"] .duration').click();
  await expect(p.locator('[data-turn="t-rich"] .activity')).toHaveCount(0);

  await p.evaluate(() => window.dispatchEvent(new Event("pt-point")));
  await p
    .locator('[data-turn="t-rich"] .markdown p', { hasText: "Paragraph 2:" })
    .click();
  await p.getByRole("button", { name: "Add to draft", exact: true }).click();
  await expect(p.locator(".chip")).toHaveCount(2);

  // Scroll away to very bottom, then click chip 2 (Paragraph 2) -> Paragraph 2 is targeted & inside viewport!
  const thread = p.locator('[data-pane="chat"] .thread');
  await thread.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await p.locator(".chip").nth(1).locator("button").first().click();
  const para2 = p.locator('[data-turn="t-rich"] .markdown p', {
    hasText: "Paragraph 2:",
  });
  await expect(para2).toHaveClass(/target/);
  const para2Visible = await para2.evaluate((el) => {
    const scroller = el.closest(".thread")!;
    const er = el.getBoundingClientRect();
    const sr = scroller.getBoundingClientRect();
    return er.top >= sr.top - 4 && er.bottom <= sr.bottom + 4;
  });
  expect(para2Visible).toBe(true);

  // Click chip 1 (tool inside collapsed Worked) -> Worked expands and tool summary is targeted!
  await p.locator(".chip").nth(0).locator("button").first().click();
  await expect(p.locator('[data-turn="t-rich"] .activity')).toBeVisible();
  // Re-collapse t-rich so Find test below verifies temporary folded reveal!
  await p.locator('[data-turn="t-rich"] .duration').click();
  await expect(p.locator('[data-turn="t-rich"] .activity')).toHaveCount(0);

  // 6. Scroll position preservation across session switches (even when new turns arrive while away), Jump to latest, and minimap current/preview.
  await thread.hover();
  await p.mouse.wheel(0, -600);
  await expect(p.locator("[data-jump-latest]")).toBeVisible();
  const savedScrollTop = await thread.evaluate((el) => el.scrollTop);
  await expect(p.locator(".minimap button.current")).toHaveCount(1);
  await p.locator(".minimap button").first().hover();
  await expect(p.locator("[data-minimap-preview]")).toBeVisible();

  await p.locator(".session", { hasText: "Session Beta" }).click();
  await expect(p.locator('[data-turn="tb-1"]')).toBeVisible();
  // Emit a new turn in Session Alpha while viewing Session Beta
  viewATranscript = [
    ...viewATranscript,
    { ...turn, turn_id: "t-while-away" },
  ];
  await p.locator(".session", { hasText: "Session Alpha" }).click();
  await expect(p.locator('[data-turn="t-while-away"]')).toBeVisible();
  const restoredTop = await thread.evaluate((el) => el.scrollTop);
  expect(Math.abs(restoredTop - savedScrollTop)).toBeLessThan(30);

  // 7. Cmd+F Find-in-conversation reveals match inside folded Worked tool output and re-folds temporary disclosure on Escape!
  // Note: t-live was manually expanded earlier, while t-rich is collapsed.
  await expect(p.locator('[data-turn="t-live"] .activity')).toBeVisible();
  await p.locator('[data-pane="chat"]').click({ position: { x: 12, y: 12 } });
  await p.keyboard.press("Meta+KeyF");
  const findInput = p.locator("[data-find-input]");
  await expect(findInput).toBeFocused();
  await findInput.fill("needle_inside_folded_tool_output");
  await expect(p.locator("[data-find-count]")).toHaveText("1 / 1");
  await expect(p.locator('[data-turn="t-rich"] .activity')).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(p.locator("[data-find-bar]")).toHaveCount(0);
  // Temporary disclosure on t-rich re-folded, manual disclosure on t-live preserved!
  await expect(p.locator('[data-turn="t-rich"] .activity')).toHaveCount(0);
  await expect(p.locator('[data-turn="t-live"] .activity')).toBeVisible();

  // Click Jump to latest -> scrolls to bottom and hides button.
  await p.locator("[data-jump-latest]").click();
  await expect(p.locator("[data-jump-latest]")).toHaveCount(0);
});

test("REQ-008 composer @file & /slash completion, visual-line history, Back/Forward, Cmd+1..9, modal focus restore, and maximized Compose", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  const calls: Record<string, unknown>[] = [];
  const mkSession = (key: string, title: string, project: string) => ({
    ...session,
    session_key: key,
    session_id: key.split(":")[1],
    title,
    project_name: project,
  });
  const sessions = [
    mkSession("local:s1", "Alpha One", "proj-1"),
    mkSession("local:s2", "Beta Two", "proj-1"),
    mkSession("local:s3", "Gamma Three", "proj-2"),
    mkSession("local:s4", "Delta Four", "proj-2"),
  ];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions,
          archived_recent: [],
          slash_commands: [
            {
              canonical: "/model",
              aliases: ["/m"],
              description: "Switch model",
            },
            {
              canonical: "/model-option",
              aliases: [],
              description: "Set model option",
            },
            {
              canonical: "/help",
              aliases: ["/h"],
              description: "Show commands",
            },
          ],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({
          ...view,
          session_key: req.session_key,
          catalog: {
            models: [{ locator: "anthropic/claude-sonnet-4.5" }],
            facets: ["execute"],
            mcp_servers: [],
          },
          transcript: [
            {
              ...turn,
              turn_id: "t-hist",
              user_prompt: { text: "Historical prompt one" },
            },
            {
              ...turn,
              turn_id: "t-running",
              generation: 9,
              prompt_id: "p-running",
              user_prompt: null,
              completion: {
                state: "in_progress",
                started_at_ms: Date.now() - 2000,
              },
              final_answer_markdown: null,
            },
          ],
          attached: {
            ...view.attached,
            surfaces: [
              {
                id: "jj",
                kind: "vcs_diff",
                title: "Working diff",
                diff_files: [
                  {
                    path: "src/main.rs",
                    status: "modified",
                    hunks: ["@@ -1 +1 @@\n-old\n+new"],
                  },
                ],
              },
            ],
          },
        });
        return;
      }
      if (req.type === "search_session_files") {
        reply({
          entries: [
            { path: "src/main.rs", kind: "file" },
            { path: "src/lib.rs", kind: "file" },
          ],
        });
        return;
      }
      if (req.type === "get_vcs_diff") {
        reply({
          available: true,
          summary: "1 file changed",
          files: [
            {
              path: "src/main.rs",
              status: "modified",
              hunks: ["@@ -1 +1 @@\n-old\n+new"],
            },
          ],
        });
        return;
      }
      if (req.type === "send_prompt") {
        reply({
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        });
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  const composer = p.locator("[data-composer]");
  await expect(composer).toBeVisible();

  // 1. @file completion replaces partial token (@main -> @src/main.rs ) and ArrowDown + Enter selects 2nd file without sending.
  await composer.click();
  await p.keyboard.type("Look at @main");
  await expect(p.locator(".suggestions button")).toHaveCount(2);
  await p.keyboard.press("Tab");
  await expect(composer).toHaveText("Look at @src/main.rs ");
  await expect(p.locator(".suggestions")).toHaveCount(0);

  await p.keyboard.type("and @");
  await expect(p.locator(".suggestions button")).toHaveCount(2);
  await p.keyboard.press("ArrowDown");
  await expect(p.locator(".suggestions button").nth(1)).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await p.keyboard.press("Enter");
  await expect(composer).toHaveText("Look at @src/main.rs and @src/lib.rs ");
  expect(calls.filter((c) => c.type === "send_prompt")).toHaveLength(0);

  // 2. /slash completion: partial "/mod" + Enter completes "/model " without error; exact "/model" + Enter opens popup!
  await composer.fill("/mod");
  await expect(p.locator(".suggestions button").first()).toContainText("/model");
  await p.keyboard.press("Enter");
  await expect(composer).toHaveText("/model ");
  await expect(p.locator(".notice")).toHaveCount(0);

  await composer.fill("/model");
  await expect(p.locator(".suggestions button").first()).toContainText("/model");
  await p.keyboard.press("Enter");
  await expect(p.locator('[data-session-popup="model"]')).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(p.locator('[data-session-popup="model"]')).toHaveCount(0);

  // 3. Cmd+K -> Escape restores composer focus & caret offset WITHOUT cancelling the active turn!
  await composer.fill("Draft before palette");
  await composer.evaluate((el) => {
    const tn = el.firstChild!;
    const r = document.createRange();
    r.setStart(tn, 5);
    r.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  });
  await p.keyboard.press("Meta+KeyK");
  await expect(p.locator(".overlay")).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(p.locator(".overlay")).toHaveCount(0);
  await expect(composer).toBeFocused();
  expect(
    await composer.evaluate(() => window.getSelection()?.anchorOffset ?? -1),
  ).toBe(5);
  expect(calls.filter((c) => c.type === "cancel_turn")).toHaveLength(0);

  // 4. Visual-line-aware prompt history: wrapped single paragraph + selection + stashed draft with chip!
  await composer.fill("");
  await p.evaluate(() => window.dispatchEvent(new Event("pt-point")));
  await p.locator('[data-turn="t-hist"] .operator').click();
  await p.getByRole("button", { name: "Add to draft", exact: true }).click();
  await expect(p.locator(".chip")).toHaveCount(1);
  const wrappedSentence =
    "Review every visual line of this wrapped paragraph carefully before recalling history. ".repeat(
      5,
    );
  await p.keyboard.type(wrappedSentence);
  // Caret is at the end (last visual line of wrapped paragraph) -> ArrowUp must NOT replace draft with history!
  await p.keyboard.press("ArrowUp");
  await expect(composer).toContainText("Review every visual line");
  await expect(p.locator(".chip")).toHaveCount(1);

  // Non-collapsed selection -> ArrowUp must NOT replace draft with history!
  await composer.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let lastText: Text | null = null;
    while (walker.nextNode()) lastText = walker.currentNode as Text;
    if (!lastText) throw new Error("missing text");
    const r = document.createRange();
    r.setStart(lastText, 0);
    r.setEnd(lastText, 12);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  });
  await p.keyboard.press("ArrowUp");
  await expect(composer).toContainText("Review every visual line");
  await expect(p.locator(".chip")).toHaveCount(1);

  // Place caret at very start of composer (first visual line) -> ArrowUp recalls history; ArrowDown restores wrapped draft + chip!
  await composer.evaluate((el) => {
    const r = document.createRange();
    r.setStart(el, 0);
    r.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  });
  await p.keyboard.press("ArrowUp");
  await expect(composer).toHaveText("/model");
  await p.keyboard.press("ArrowUp");
  await expect(composer).toHaveText("Historical prompt one");
  await p.keyboard.press("ArrowDown");
  await expect(composer).toHaveText("/model");
  await p.keyboard.press("ArrowDown");
  await expect(composer).toContainText("Review every visual line");
  await expect(p.locator(".chip")).toHaveCount(1);

  // 5. Back (Cmd+[) + Forward (Cmd+]) + branch clearing, prev/next session, and Cmd+1..9 over visible unfolded groups.
  await p.locator(".session", { hasText: "Beta Two" }).click();
  await expect(p.locator(".session.chosen")).toContainText("Beta Two");
  await p.locator(".session", { hasText: "Gamma Three" }).click();
  await expect(p.locator(".session.chosen")).toContainText("Gamma Three");

  await p.keyboard.press("Meta+BracketLeft");
  await expect(p.locator(".session.chosen")).toContainText("Beta Two");
  await p.keyboard.press("Meta+BracketLeft");
  await expect(p.locator(".session.chosen")).toContainText("Alpha One");
  await p.keyboard.press("Meta+BracketRight");
  await expect(p.locator(".session.chosen")).toContainText("Beta Two");
  await p.keyboard.press("Meta+BracketRight");
  await expect(p.locator(".session.chosen")).toContainText("Gamma Three");

  // Back to Beta Two, visit Delta Four -> clears forward path to Gamma Three!
  await p.keyboard.press("Meta+BracketLeft");
  await expect(p.locator(".session.chosen")).toContainText("Beta Two");
  await p.locator(".session", { hasText: "Delta Four" }).click();
  await expect(p.locator(".session.chosen")).toContainText("Delta Four");
  await p.keyboard.press("Meta+BracketRight");
  await expect(p.locator(".session.chosen")).toContainText("Delta Four");

  // Collapse proj-1 group -> Cmd+1 selects first visible session ("Gamma Three")!
  await p.locator(".sidebar .project", { hasText: "proj-1" }).click();
  await p.keyboard.press("Meta+Digit1");
  await expect(p.locator(".session.chosen")).toContainText("Gamma Three");
  await p.keyboard.press("Meta+Shift+BracketRight");
  await expect(p.locator(".session.chosen")).toContainText("Delta Four");
  await p.keyboard.press("Meta+Shift+BracketLeft");
  await expect(p.locator(".session.chosen")).toContainText("Gamma Three");

  // 6. Maximized Diff -> clicking floating Compose focuses [data-composer] at end of draft!
  await composer.fill("Existing review note");
  await p.locator("[data-toggle-drawer]").click();
  await p.locator('[data-rs-action="review"]').click();
  const jjPane = p.locator('[data-pane="jj"]');
  await expect(jjPane).toBeVisible();
  await p.locator("[data-right-sidebar-zoom]").click();
  await expect(p.locator("[data-workbench]")).toHaveAttribute(
    "data-workbench-layout",
    "full",
  );
  await p.locator("[data-floating-composer-toggle]").click();
  const floatingComposer = p.locator(".workbench-main.floating [data-composer]");
  await expect(floatingComposer).toBeFocused();
  expect(
    await floatingComposer.evaluate(
      () => window.getSelection()?.anchorOffset ?? -1,
    ),
  ).toBe("Existing review note".length);
});

test("REQ-009 Cmd+F fixes (refresh stability, Istanbul Unicode, inline Markdown), composer resize anchoring, and denied clipboard safety", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });

  const mdBody = [
    "**Fixed** the file reader in İstanbul.",
    "",
    ...Array.from(
      { length: 40 },
      (_, i) =>
        `Paragraph ${i + 1}: Steady reading line for find and resize verification.`,
    ),
  ].join("\n\n");

  let emit = (_ev: unknown) => {};
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [session],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({
          ...view,
          transcript: [
            {
              ...turn,
              turn_id: "t-find-1",
              pre_answer_prose: ["**Folded** inline phrase inside Worked"],
              final_answer_markdown: mdBody,
            },
          ],
        });
        return;
      }
      reply();
    });
  });

  await p.setViewportSize({ width: 1180, height: 800 });
  await p.goto("/?pt_token=test");
  const thread = p.locator('[data-pane="chat"] .thread');
  await expect(p.locator('[data-turn="t-find-1"]')).toBeVisible();

  // 1. Composer growth/shrink & window resize keep bottom anchored when following, and preserve scrollTop when reading earlier text!
  const gapAtBottom = async () =>
    thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  expect(await gapAtBottom()).toBeLessThan(12);

  const composer = p.locator("[data-composer]");
  await composer.fill(Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`).join("\n"));
  await expect.poll(gapAtBottom).toBeLessThan(12);

  await p.setViewportSize({ width: 1180, height: 640 });
  await expect.poll(gapAtBottom).toBeLessThan(12);

  await composer.fill("");
  await p.setViewportSize({ width: 1180, height: 800 });
  await expect.poll(gapAtBottom).toBeLessThan(12);

  // Scroll up via real user wheel (reading earlier text, follow = false) -> composer grow/shrink preserves scrollTop!
  await thread.hover();
  await p.mouse.wheel(0, -600);
  await expect(p.locator("[data-jump-latest]")).toBeVisible();
  const readingScrollTop = await thread.evaluate((el) => el.scrollTop);
  await composer.fill(Array.from({ length: 10 }, (_, i) => `Draft ${i + 1}`).join("\n"));
  expect(Math.abs((await thread.evaluate((el) => el.scrollTop)) - readingScrollTop)).toBeLessThan(6);
  await composer.fill("");
  expect(Math.abs((await thread.evaluate((el) => el.scrollTop)) - readingScrollTop)).toBeLessThan(6);

  // 2. Cmd+F: Unicode "stanbul" in "İstanbul", inline Markdown "**Fixed** the file", folded "**Folded** inline", and active match stability on new turn!
  await p.locator('[data-pane="chat"]').click({ position: { x: 14, y: 14 } });
  await p.keyboard.press("Meta+KeyF");
  const findInput = p.locator("[data-find-input]");

  await findInput.fill("stanbul");
  await expect(p.locator("[data-find-count]")).toHaveText("1 / 1");

  await findInput.fill("Fixed the file");
  await expect(p.locator("[data-find-count]")).toHaveText("1 / 1");

  await findInput.fill("Folded inline");
  await expect(p.locator("[data-find-count]")).toHaveText("1 / 1");
  await expect(p.locator('[data-turn="t-find-1"] .activity')).toBeVisible();

  await findInput.fill("Paragraph");
  await expect(p.locator("[data-find-count]")).toHaveText("1 / 40");
  await p.locator("[data-find-next]").click();
  await p.locator("[data-find-next]").click();
  await expect(p.locator("[data-find-count]")).toHaveText("3 / 40");
  const topAtMatch3 = await thread.evaluate((el) => el.scrollTop);

  // Append a new turn containing "Paragraph 41" -> active match MUST stay 3 / 41 (never jump to 1 / 41!) and scrollTop stays undisturbed!
  emit({
    type: "session_turn_delta",
    session_key: "local:a",
    fyi_updates: [],
    queued_inputs: [],
    turn: {
      ...turn,
      turn_id: "t-find-2",
      final_answer_markdown: "Paragraph 41: newly streamed turn.",
    },
  });
  await expect(p.locator("[data-find-count]")).toHaveText("3 / 41");
  expect(
    Math.abs((await thread.evaluate((el) => el.scrollTop)) - topAtMatch3),
  ).toBeLessThan(6);
  await p.keyboard.press("Escape");

  // 3. Denied clipboard on Session ID Copy must NOT show Copied, must clean up fallback textarea, and must preserve composer focus/selection!
  await composer.fill("Keep focus here");
  await composer.evaluate((el) => {
    const tn = el.firstChild!;
    const r = document.createRange();
    r.setStart(tn, 4);
    r.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    el.focus();
  });
  await p.evaluate(() => {
    if (navigator.clipboard) {
      Object.defineProperty(navigator.clipboard, "writeText", {
        configurable: true,
        value: async () => {
          throw new Error("Clipboard denied");
        },
      });
    }
    document.execCommand = () => false;
  });
  const copySidBtn = p.locator("[data-copy-session-id]");
  await copySidBtn.click();
  await expect(copySidBtn).not.toContainText("Copied");
  expect(await p.evaluate(() => document.querySelectorAll("body > textarea").length)).toBe(0);
});

test("REQ-009 lazy new session (Opt+N & group +), Cmd+P project picker, destination retargeting, abandoned drafts, same path on two hosts, inaccessible project, and late start response", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });

  const calls: Record<string, unknown>[] = [];
  let delayNextCreateMs = 0;
  let pickedFolderPath: string | null = "/work/picked-app";
  const liveSessions = [
    {
      ...session,
      session_key: "local:s1",
      session_id: "s1",
      host_id: "local",
      project_path: "/work/alpha",
      project_name: "alpha",
      title: "Established Alpha",
    },
  ];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      const fail = (code: string, message: string) =>
        ws.send(JSON.stringify({ id, res: { ok: false, error: { code, message } } }));

      if (req.type === "get_bootstrap") {
        reply({
          sessions: liveSessions,
          archived_recent: [],
          slash_commands: [],
          hosts: [
            {
              host_id: "local",
              label: "local",
              is_local: true,
              connection_state: "connected",
            },
            {
              host_id: "ssh:prod",
              label: "prod",
              ssh_target: "prod",
              is_local: false,
              connection_state: "connected",
            },
          ],
        });
        return;
      }
      if (req.type === "list_projects") {
        reply({
          roots: ["~/src"],
          projects: [
            {
              host_id: "local",
              remote_host_label: null,
              project_path: "/work/alpha",
              project_name: "alpha",
              source: "active",
              last_used_at_ms: 9000,
            },
            {
              host_id: "local",
              remote_host_label: null,
              project_path: "/srv/shared-svc",
              project_name: "shared-svc",
              source: "recent",
              last_used_at_ms: 8000,
            },
            {
              host_id: "ssh:prod",
              remote_host_label: "prod",
              project_path: "/srv/shared-svc",
              project_name: "shared-svc",
              source: "recent",
              last_used_at_ms: 7000,
            },
            {
              host_id: "local",
              remote_host_label: null,
              project_path: "/Users/timo/src/discovered-tool",
              project_name: "discovered-tool",
              source: "discovered",
              last_used_at_ms: 0,
            },
          ],
        });
        return;
      }
      if (req.type === "pick_project_folder") {
        reply({ path: pickedFolderPath });
        return;
      }
      if (req.type === "search_project_files") {
        reply({ entries: [{ path: "Cargo.toml", kind: "file" }] });
        return;
      }
      if (req.type === "create_session") {
        if (String(req.project_path).includes("broken")) {
          fail(
            "inaccessible_project",
            `Project directory is not accessible: ${req.project_path}`,
          );
          return;
        }
        const finishCreate = () => {
          const sid = "created-" + calls.filter((c) => c.type === "create_session").length;
          const hostId = String(req.host_id || "local");
          const pPath = String(req.project_path);
          const pName = pPath.split("/").filter(Boolean).at(-1) || pPath;
          const created = {
            ...session,
            session_key: `${hostId}:${sid}`,
            session_id: sid,
            host_id: hostId,
            remote_host_label: hostId.startsWith("ssh:") ? hostId.slice(4) : null,
            project_path: pPath,
            project_name: pName,
            title: "Created " + pName,
          };
          liveSessions.push(created);
          reply({ session: created });
        };
        if (delayNextCreateMs > 0) {
          const waitMs = delayNextCreateMs;
          delayNextCreateMs = 0;
          setTimeout(finishCreate, waitMs);
        } else {
          finishCreate();
        }
        return;
      }
      if (req.type === "subscribe_session") {
        const found = liveSessions.find((s) => s.session_key === req.session_key);
        reply({
          ...view,
          session_key: req.session_key,
          header: {
            ...view.header,
            cwd: found?.project_path || "/work/alpha",
            project_cwd: found?.project_path || "/work/alpha",
            title: found?.title || "Session",
          },
        });
        return;
      }
      if (req.type === "send_prompt") {
        reply({
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        });
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  const composer = p.locator("[data-composer]");
  await expect(p.locator("[data-composer-project]")).toHaveCount(0);

  // 1. Opt+N opens a fresh lazy conversation immediately in current project (alpha on local), composer focused, ZERO daemon spawned!
  await p.keyboard.press("Alt+KeyN");
  await expect(composer).toBeFocused();
  await expect(p.locator("[data-composer-project]")).toHaveText("alpha");
  expect(calls.filter((c) => c.type === "create_session")).toHaveLength(0);

  // 2. Type draft in unsent new conversation, press Cmd+P -> switch destination to /srv/shared-svc on ssh:prod (distinct from local:/srv/shared-svc!) preserving draft!
  await p.keyboard.type("Investigate remote service ");
  await p.keyboard.press("Meta+KeyP");
  await expect(p.getByRole("dialog", { name: "Open project" })).toBeVisible();
  // Current project ("alpha") is preselected initially.
  await expect(p.locator('.modal .result[data-kbd-focus="true"]')).toContainText(
    "alpha",
  );
  const pickerInput = p.getByLabel("Search projects or enter path");
  await pickerInput.fill("shared");
  await expect(p.locator(".modal .project-result")).toHaveCount(1);
  await p.getByLabel("Device or host").selectOption("ssh:prod");
  await expect(p.locator('.modal .result[data-kbd-focus="true"]')).toContainText(
    "prod",
  );
  await p.keyboard.press("Enter");

  // Draft destination switched in-place to shared-svc · prod, draft preserved, composer focused, still ZERO daemons spawned!
  await expect(p.locator("[data-composer-project]")).toHaveText(
    "shared-svc · prod",
  );
  await expect(composer).toHaveText("Investigate remote service ");
  await expect(composer).toBeFocused();
  expect(calls.filter((c) => c.type === "create_session")).toHaveLength(0);

  // 3. Cmd+P -> Escape returns focus unchanged without spawning or cancelling anything.
  await p.keyboard.press("Meta+KeyP");
  await expect(p.getByRole("dialog", { name: "Open project" })).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(p.getByRole("dialog")).toHaveCount(0);
  await expect(composer).toBeFocused();

  // 4. Switching away from non-empty draft preserves it as an abandoned draft in the sidebar; empty draft is pruned automatically!
  await p.locator(".session", { hasText: "Established Alpha" }).click();
  await expect(
    p.locator(".session", { hasText: "Investigate remote service" }),
  ).toBeVisible();
  // Press Opt+N in Established Alpha (empty draft) and click back without typing -> empty draft is pruned!
  await p.keyboard.press("Alt+KeyN");
  await expect(p.locator(".session")).toHaveCount(3);
  await p.locator(".session", { hasText: "Established Alpha" }).click();
  await expect(p.locator(".session")).toHaveCount(2);

  // 5. Sidebar project + opens fresh conversation in that group; inaccessible manual path preserves draft on error; Open Folder retargets; late start response does NOT hijack focus!
  await p
    .locator(".project-head", { hasText: "alpha" })
    .locator("[data-project-new]")
    .click();
  await expect(composer).toBeFocused();
  await p.keyboard.type("Build new picker");

  // Retarget to manual inaccessible path /nonexistent/broken and press Enter to send -> error shown, draft preserved!
  await p.keyboard.press("Meta+KeyP");
  await p.getByLabel("Search projects or enter path").fill("/nonexistent/broken");
  await p.keyboard.press("Enter");
  await expect(p.locator("[data-composer-project]")).toHaveText("broken");
  await p.keyboard.press("Enter");
  await expect(p.locator(".notice")).toContainText("not accessible");
  await expect(composer).toHaveText("Build new picker");

  // Retarget via native Open Folder... (/work/picked-app), then trigger delayed create_session and rapidly switch back to Established Alpha!
  await p.keyboard.press("Meta+KeyP");
  await p.locator("[data-pick-folder]").click();
  await expect(p.locator("[data-composer-project]")).toHaveText("picked-app");

  delayNextCreateMs = 350;
  await p.keyboard.press("Enter"); // starts create_session in background
  await p.locator(".session", { hasText: "Established Alpha" }).click();
  await expect(p.locator(".session.chosen")).toContainText("Established Alpha");

  // Wait for late create_session + send_prompt to finish -> session created on local:/work/picked-app (never old host!), prompt sent there, focus NOT hijacked from Established Alpha!
  await expect
    .poll(() =>
      calls.find(
        (c) => c.type === "send_prompt" && c.text === "Build new picker",
      ),
    )
    .toBeTruthy();
  const sentCall = calls.find(
    (c) => c.type === "send_prompt" && c.text === "Build new picker",
  )!;
  expect(String(sentCall.session_key)).toMatch(/^local:created-/);
  await expect(p.locator(".session.chosen")).toContainText("Established Alpha");
  await expect(
    p.locator(".session", { hasText: "Created picked-app" }),
  ).toBeVisible();
});

test("REQ-010 smooth streaming, split Unicode, typing under stream load, large-paste fold/edit/undo/restore, file & image drop, sticky code bar, reading anchor, and queue recall", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.addInitScript(() => {
    (window as unknown as { __copiedText?: string }).__copiedText = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (t: string) => {
          (window as unknown as { __copiedText?: string }).__copiedText = t;
        },
      },
    });
  });

  const calls: Record<string, unknown>[] = [];
  let emit = (_ev: unknown) => {};
  let queuedInputs: Array<{
    id: string;
    preview: string;
    image_count?: number;
    queue_revision?: number | null;
  }> = [{ id: "q-1", preview: "Queued follow-up task to refine" }];
  let queueRev = 1;
  let nextQueueSend = false;
  let holdDequeue = false;
  let releaseDequeue = () => {};
  const mirroredStore: Record<string, unknown> = {};
  const tallCode = [
    "```rust",
    ...Array.from({ length: 45 }, (_, i) => `fn step_${i + 1}() -> usize { ${i + 1} }`),
    "```",
    "",
    ...Array.from(
      { length: 24 },
      (_, i) => `Anchor paragraph ${i + 1}: steady text below tall code block.\n`,
    ),
  ].join("\n");

  const initialTurns = [
    {
      ...turn,
      turn_id: "t-above",
      user_prompt: { text: "Earlier turn with tall activity" },
      activity_groups: [
        {
          group_id: "g-tall",
          kind: "read",
          label: "Read 12 files",
          items: Array.from({ length: 12 }, (_, i) => ({
            tool_name: "file_read",
            tool_use_id: `tu-above-${i}`,
            input_json: { path: `src/mod_${i}.rs` },
            summary_label: `Read src/mod_${i}.rs`,
            status: "ok",
          })),
        },
      ],
      final_answer_markdown: "Earlier short summary.",
    },
    {
      ...turn,
      turn_id: "t-code",
      user_prompt: { text: "Show tall Rust implementation" },
      final_answer_markdown: tallCode,
    },
  ];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [
            {
              ...session,
              project_path: "/work/atlas",
              project_name: "atlas",
            },
            {
              ...session,
              session_key: "local:other",
              session_id: "other",
              title: "Other Session",
              project_path: "/work/atlas",
              project_name: "atlas",
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          client_store: { prompt_drafts: mirroredStore },
        });
        return;
      }
      if (req.type === "put_client_store_entry") {
        if (req.namespace === "prompt_drafts") {
          if (req.value == null) delete mirroredStore[String(req.key)];
          else mirroredStore[String(req.key)] = req.value;
        }
        reply({ applied: true });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({
          ...view,
          session_key: req.session_key,
          transcript: initialTurns,
          queued_inputs: req.session_key === "local:a" ? queuedInputs : [],
        });
        return;
      }
      if (req.type === "search_session_files") {
        reply({
          entries: [{ path: "src/main.rs", kind: "file" }],
        });
        return;
      }
      if (req.type === "dequeue_newest_prompt") {
        const finishDequeue = () => {
          const popped = queuedInputs[queuedInputs.length - 1];
          if (popped?.id === "q-foreign") {
            reply({ applied: true, dequeued_item: null });
            return;
          }
          queuedInputs = queuedInputs.slice(0, -1);
          queueRev += 1;
          queuedInputs = queuedInputs.map((q) => ({
            ...q,
            queue_revision: queueRev,
          }));
          reply({
            applied: true,
            dequeued_item: popped
              ? { id: popped.id, content: popped.preview, images: [] }
              : null,
          });
          queueMicrotask(() =>
            emit({
              type: "session_turn_delta",
              session_key: "local:a",
              turn: initialTurns[1],
              fyi_updates: [],
              queued_inputs: queuedInputs,
            }),
          );
        };
        if (holdDequeue) {
          releaseDequeue = finishDequeue;
          return;
        }
        finishDequeue();
        return;
      }
      if (req.type === "send_prompt") {
        if (nextQueueSend) {
          nextQueueSend = false;
          queueRev += 1;
          const qid = `q-real-${queueRev}`;
          const preview = String(req.text || "").slice(0, 32) + "…";
          const imgs = Array.isArray(req.images) ? req.images : [];
          queuedInputs = [
            ...queuedInputs.map((q) => ({ ...q, queue_revision: queueRev })),
            {
              id: qid,
              preview,
              image_count: imgs.length,
              queue_revision: queueRev,
            },
          ];
          reply({
            client_draft_id: req.client_draft_id,
            disposition: "queued",
            queue_item_id: qid,
          });
          queueMicrotask(() =>
            emit({
              type: "session_turn_delta",
              session_key: "local:a",
              turn: initialTurns[1],
              fyi_updates: [],
              queued_inputs: queuedInputs,
            }),
          );
          return;
        }
        reply({
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        });
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");

  // 1. Historical turns render full Markdown immediately (never replayed as typewriter!).
  const codeHead = p.locator('[data-turn="t-code"] [data-code-head]');
  await expect(codeHead.locator("[data-code-lang]")).toHaveText("rust");
  await codeHead.locator("[data-copy-code]").click();
  const copiedRust = await p.evaluate(
    () => (window as unknown as { __copiedText?: string }).__copiedText || "",
  );
  expect(copiedRust).toContain("fn step_1() -> usize { 1 }");
  expect(copiedRust).not.toContain("```");
  expect(copiedRust.startsWith("rust")).toBe(false);

  // 2. Above-viewport reading anchor: scroll partway down (follow = false), expand t-above's Worked block ABOVE viewport -> anchor paragraph stays put!
  const thread = p.locator('[data-pane="chat"] .thread');
  const anchorPara = p.locator('[data-turn="t-code"] .markdown p', {
    hasText: "Anchor paragraph 6:",
  });
  await anchorPara.scrollIntoViewIfNeeded();
  await thread.hover();
  await p.mouse.wheel(0, -160);
  await expect(p.locator("[data-jump-latest]")).toBeVisible();
  const yBeforeExpand = await anchorPara.evaluate(
    (el) => el.getBoundingClientRect().top,
  );
  // Trigger disclosure expansion above viewport without Playwright scrolling the viewport up first!
  await p
    .locator('[data-turn="t-above"] .duration')
    .evaluate((b: HTMLElement) => b.click());
  await expect(p.locator('[data-turn="t-above"] .activity')).toHaveCount(1);
  await expect
    .poll(async () =>
      Math.abs(
        (await anchorPara.evaluate((el) => el.getBoundingClientRect().top)) -
          yBeforeExpand,
      ),
    )
    .toBeLessThan(8);
  // Also narrow the viewport width while reading -> above-viewport text wraps onto more lines, and reading anchor stays pinned!
  await p.setViewportSize({ width: 960, height: 760 });
  await expect
    .poll(async () =>
      Math.abs(
        (await anchorPara.evaluate((el) => el.getBoundingClientRect().top)) -
          yBeforeExpand,
      ),
    )
    .toBeLessThan(12);
  await p.setViewportSize({ width: 1280, height: 800 });

  // Return to bottom before testing live smooth streaming!
  await p.locator("[data-jump-latest]").click();

  // 3. Smooth live streaming + split surrogate Unicode + concurrent typing latency check + instant terminal flush!
  const burstChunkA =
    "Opening live answer 🚀✨🧪 with emoji and steady cadence. " +
    "Streaming progressive prose ".repeat(14);
  emit({
    type: "session_turn_delta",
    session_key: "local:a",
    fyi_updates: [],
    queued_inputs: queuedInputs,
    turn: {
      ...turn,
      turn_id: "t-stream",
      generation: 5,
      prompt_id: "p-stream",
      activity_groups: [],
      pre_answer_prose: [],
      completion: { state: "in_progress", started_at_ms: Date.now() - 500 },
      final_answer_markdown: burstChunkA,
    },
  });
  const streamMd = p.locator('[data-turn="t-stream"] .markdown');
  await expect(streamMd).toContainText("Opening live answer");
  const snapMid = await streamMd.evaluate((el) => el.textContent || "");
  expect(snapMid).not.toContain("\uFFFD");
  expect(snapMid.length).toBeGreaterThan(15);
  expect(snapMid.length).toBeLessThan(burstChunkA.length);

  // Type into composer concurrently while bursty deltas arrive -> zero lost keystrokes & fast input!
  const composer = p.locator("[data-composer]");
  await composer.click();
  const t0 = Date.now();
  const burstTimer = setInterval(() => {
    emit({
      type: "session_turn_delta",
      session_key: "local:a",
      fyi_updates: [],
      queued_inputs: queuedInputs,
      turn: {
        ...turn,
        turn_id: "t-stream",
        generation: 5,
        prompt_id: "p-stream",
        activity_groups: [],
        pre_answer_prose: [],
        completion: { state: "in_progress", started_at_ms: Date.now() - 500 },
        final_answer_markdown:
          burstChunkA + "\n\n```ts\nconst ok = true;\n```\nMore live words.",
      },
    });
  }, 18);
  await p.keyboard.type("Keep my local note");
  clearInterval(burstTimer);
  const typingElapsedMs = Date.now() - t0;
  expect(typingElapsedMs).toBeLessThan(2500);
  await expect(composer).toHaveText("Keep my local note");

  // Terminal completion flushes remaining animated backlog immediately!
  const finalStreamMd =
    burstChunkA + "\n\nFinal flushed sentence after completion 🚀.";
  emit({
    type: "session_turn_delta",
    session_key: "local:a",
    fyi_updates: [],
    queued_inputs: queuedInputs,
    turn: {
      ...turn,
      turn_id: "t-stream",
      generation: 5,
      prompt_id: "p-stream",
      activity_groups: [],
      pre_answer_prose: [],
      completion: { state: "completed_collapsed", duration_ms: 1400 },
      final_answer_markdown: finalStreamMd,
    },
  });
  await expect(streamMd).toContainText(
    "Final flushed sentence after completion 🚀.",
  );

  // 4. Queued prompt recall:
  // 4a. Refuse before dequeue when the revision is missing.
  const dequeuesBefore = calls.filter(
    (c) => c.type === "dequeue_newest_prompt",
  ).length;
  await p.locator("[data-recall-queued]").click();
  await expect(p.locator("[data-stashed-draft]")).toHaveCount(0);
  expect(
    calls.filter((c) => c.type === "dequeue_newest_prompt").length,
  ).toBe(dequeuesBefore);
  await expect(composer).toHaveText("Keep my local note");

  // An empty withdrawal response must never replace a draft with preview text.
  queuedInputs = [
    {
      id: "q-foreign",
      preview: "Queued from TUI…",
      queue_revision: ++queueRev,
    },
  ];
  emit({
    type: "session_turn_delta",
    session_key: "local:a",
    turn: initialTurns[1],
    fyi_updates: [],
    queued_inputs: queuedInputs,
  });
  await expect(p.locator("[data-queued-prompt]")).toContainText("Queued from TUI…");
  await p.locator("[data-recall-queued]").click();
  await expect(p.locator(".compose .notice")).toContainText(
    "Withdrawal unconfirmed",
  );
  await expect(composer).toHaveText("Keep my local note");

  // 4b. Seed a real queued acknowledgement with full text (> preview) + image attachment!
  queuedInputs = [];
  emit({
    type: "session_turn_delta",
    session_key: "local:a",
    turn: initialTurns[1],
    fyi_updates: [],
    queued_inputs: queuedInputs,
  });
  await composer.fill(
    "Queued follow-up task to refine with full untruncated payload details",
  );
  await p.locator('.compose input[type="file"]').setInputFiles({
    name: "diagram.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ),
  });
  await expect(p.locator('.compose button[title="Remove image"]')).toHaveCount(
    1,
  );
  nextQueueSend = true;
  await composer.focus();
  await p.keyboard.press("Enter");
  await expect(p.locator("[data-queued-prompt]")).toContainText(
    "Queued follow-up task to refine",
  );
  await expect(composer).toHaveText("");

  // Compose a prior draft, click Edit while holding dequeue RPC, and type extra text DURING the RPC!
  await composer.fill("Keep my local note");
  holdDequeue = true;
  await p.locator("[data-recall-queued]").click();
  await composer.click();
  await p.keyboard.type(" + typed mid-rpc");
  holdDequeue = false;
  releaseDequeue();
  releaseDequeue = () => {};

  await expect(p.locator("[data-stashed-draft]")).toBeVisible();
  await expect(composer).toHaveText(
    "Queued follow-up task to refine with full untruncated payload details",
  );
  await expect(p.locator('.compose button[title="Remove image"]')).toHaveCount(
    1,
  );
  const deqCall = calls
    .filter((c) => c.type === "dequeue_newest_prompt")
    .at(-1);
  expect(deqCall?.expected_item_id).toMatch(/^q-real-/);
  expect(typeof deqCall?.expected_queue_revision).toBe("number");

  // Second recall while stashed draft + non-empty composer exist must refuse without dequeuing!
  queuedInputs = [
    {
      id: "q-second",
      preview: "Another queued note",
      queue_revision: ++queueRev,
    },
  ];
  emit({
    type: "session_turn_delta",
    session_key: "local:a",
    turn: initialTurns[1],
    fyi_updates: [],
    queued_inputs: queuedInputs,
  });
  const deqCountAfterFirst = calls.filter(
    (c) => c.type === "dequeue_newest_prompt",
  ).length;
  await p.locator("[data-recall-queued]").click();
  expect(
    calls.filter((c) => c.type === "dequeue_newest_prompt").length,
  ).toBe(deqCountAfterFirst);

  // Switch away and back, then reload page -> BOTH recalled full text + image AND stashed prior draft survive!
  await p.locator(".session", { hasText: "Other Session" }).click();
  await p.locator(".session", { hasText: "Reader" }).click();
  await expect(composer).toHaveText(
    "Queued follow-up task to refine with full untruncated payload details",
  );
  await expect(p.locator('.compose button[title="Remove image"]')).toHaveCount(
    1,
  );
  await expect(p.locator("[data-stashed-draft]")).toBeVisible();

  await p.reload();
  await expect(composer).toHaveText(
    "Queued follow-up task to refine with full untruncated payload details",
  );
  await expect(p.locator('.compose button[title="Remove image"]')).toHaveCount(
    1,
  );
  await expect(p.locator("[data-stashed-draft]")).toBeVisible();

  // Edit recalled prompt and resubmit -> prior draft (including text typed mid-RPC!) is automatically restored!
  await composer.click();
  await p.keyboard.press("End");
  await p.keyboard.type(" + refined");
  await p.keyboard.press("Enter");
  await expect
    .poll(() =>
      calls.find(
        (c) =>
          c.type === "send_prompt" &&
          c.text ===
            "Queued follow-up task to refine with full untruncated payload details + refined",
      ),
    )
    .toBeTruthy();
  await expect(composer).toHaveText("Keep my local note + typed mid-rpc");
  await expect(p.locator("[data-stashed-draft]")).toHaveCount(0);

  // 5. Large-paste folding ("Pasted text · 20 lines"), preview edit, Undo, reload restore, and send!
  await composer.fill("Prefix: ");
  await composer.evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    r.collapse(false);
    const s = window.getSelection();
    s?.removeAllRanges();
    s?.addRange(r);
  });
  const twentyLines = Array.from(
    { length: 20 },
    (_, i) => `pasted line ${i + 1} with   indentation`,
  ).join("\n");
  await composer.evaluate((el, txt) => {
    const dt = new DataTransfer();
    dt.setData("text/plain", txt);
    el.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, twentyLines);

  const pasteChip = p.locator("[data-paste-chip]");
  await expect(pasteChip.locator("[data-paste-toggle]")).toHaveText(
    "Pasted text · 20 lines",
  );
  // Expand preview & add line 21
  await pasteChip.locator("[data-paste-toggle]").click();
  const pasteEditor = pasteChip.locator("[data-paste-editor]");
  await expect(pasteEditor).toBeVisible();
  await pasteEditor.fill(twentyLines + "\npasted line 21 added");
  await expect(pasteChip.locator("[data-paste-toggle]")).toHaveText(
    "Pasted text · 21 lines",
  );
  await pasteEditor.press("Escape");

  // Remove & Cmd+Z Undo restores folded paste block!
  await pasteChip.locator("[data-paste-remove]").click();
  await expect(p.locator("[data-paste-chip]")).toHaveCount(0);
  await composer.focus();
  await p.keyboard.press("Meta+KeyZ");
  await expect(p.locator("[data-paste-chip] [data-paste-toggle]")).toHaveText(
    "Pasted text · 21 lines",
  );

  // Reload page -> folded paste chip survives reload and sends exact full text!
  await p.reload();
  await expect(p.locator("[data-paste-chip] [data-paste-toggle]")).toHaveText(
    "Pasted text · 21 lines",
  );

  // 6. Drop duplicate PNG screenshot (deduplicated to 1!), text file main.rs (content inserted without basename guessing), and unsupported archive.zip!
  await p.locator(".compose").evaluate((el) => {
    const pngBytes = Uint8Array.from(
      atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="),
      (c) => c.charCodeAt(0),
    );
    const img1 = new File([pngBytes], "shot.png", { type: "image/png" });
    const imgDup = new File([pngBytes], "shot-copy.png", { type: "image/png" });
    const rsFile = new File(["fn main() {}"], "main.rs", {
      type: "application/octet-stream",
    });
    const badZip = new File([new Uint8Array([80, 75, 3, 4])], "archive.zip", {
      type: "application/zip",
    });
    const dt = new DataTransfer();
    dt.items.add(img1);
    dt.items.add(imgDup);
    dt.items.add(rsFile);
    dt.items.add(badZip);
    el.dispatchEvent(
      new DragEvent("drop", {
        dataTransfer: dt,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect(p.locator(".notice")).toContainText(
    "Unsupported dropped file: archive.zip",
  );
  await expect(p.locator('.compose img[src^="data:image/png"]')).toHaveCount(1);
  await expect(p.locator("[data-composer]")).toContainText("fn main() {}");
  await expect(p.locator("[data-composer]")).not.toContainText("@src/main.rs");

  await p.getByTitle("Send", { exact: true }).click();
  await expect
    .poll(() =>
      calls.find(
        (c) =>
          c.type === "send_prompt" &&
          String(c.text).includes("pasted line 21 added") &&
          String(c.text).includes("fn main() {}"),
      ),
    )
    .toBeTruthy();
});

test("REQ-010 sidebar draft badge, notifications, double-click rename, project context menu, Cmd+Shift+T, workbench gestures & scroll memory, and Escape chain", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.addInitScript(() => {
    (
      window as unknown as {
        __notifs?: Array<{
          sessionKey: string;
          kind: string;
          title: string;
          click: () => void;
        }>;
        __PT_NOTIFICATION_SINK__?: (n: {
          sessionKey: string;
          kind: string;
          title: string;
          click: () => void;
        }) => void;
        __copiedText?: string;
      }
    ).__notifs = [];
    (
      window as unknown as {
        __notifs: Array<{
          sessionKey: string;
          kind: string;
          title: string;
          click: () => void;
        }>;
        __PT_NOTIFICATION_SINK__?: (n: {
          sessionKey: string;
          kind: string;
          title: string;
          click: () => void;
        }) => void;
      }
    ).__PT_NOTIFICATION_SINK__ = (n) => {
      (
        window as unknown as {
          __notifs: Array<{
            sessionKey: string;
            kind: string;
            title: string;
            click: () => void;
          }>;
        }
      ).__notifs.push(n);
    };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (t: string) => {
          (window as unknown as { __copiedText?: string }).__copiedText = t;
        },
      },
    });
  });

  const calls: Record<string, unknown>[] = [];
  let emit = (_ev: unknown) => {};
  let failNextRename = false;
  let activeSessions = [
    {
      ...session,
      session_key: "local:a",
      session_id: "a",
      host_id: "local",
      project_path: "/work/alpha",
      project_name: "alpha",
      title: "Alpha Session",
    },
    {
      ...session,
      session_key: "ssh:prod:b",
      session_id: "b",
      host_id: "ssh:prod",
      remote_host_label: "prod",
      project_path: "/srv/beta",
      project_name: "beta",
      title: "Beta Remote",
      lifecycle: "stopped",
    },
    {
      ...session,
      session_key: "local:c",
      session_id: "c",
      host_id: "local",
      project_path: "/work/alpha",
      project_name: "alpha",
      title: "Gamma Session",
      lifecycle: "stopped",
    },
  ];
  let archivedRecent: Array<Record<string, unknown>> = [];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      const fail = (code: string, message: string) =>
        ws.send(JSON.stringify({ id, res: { ok: false, error: { code, message } } }));

      if (req.type === "get_bootstrap") {
        reply({
          sessions: activeSessions,
          archived_recent: archivedRecent,
          slash_commands: [],
          client_store: {
            preferences: {
              notifications_turn_mode: "always",
            },
          },
          hosts: [
            {
              host_id: "local",
              label: "local",
              is_local: true,
              connection_state: "connected",
            },
            {
              host_id: "ssh:prod",
              label: "prod",
              ssh_target: "prod",
              is_local: false,
              connection_state: "connected",
            },
          ],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({
          ...view,
          session_key: req.session_key,
          transcript: [
            ...Array.from({ length: 18 }, (_, i) => ({
              ...turn,
              turn_id: `${req.session_key}-t-${i}`,
              user_prompt: { text: `Prompt ${i + 1} in ${req.session_key}` },
              final_answer_markdown: `Answer ${i + 1} for ${req.session_key}`,
            })),
            {
              ...turn,
              turn_id: `${req.session_key}-live`,
              generation: 11,
              prompt_id: "p-active-11",
              completion: {
                state: "in_progress",
                started_at_ms: Date.now() - 1500,
              },
              final_answer_markdown: null,
            },
          ],
          attached: {
            ...view.attached,
            jobs: [
              {
                handle: "j1",
                job_kind: "shell",
                label: "Server logs",
                status: "completed",
                command_or_model: "tail -n 200 app.log",
              },
            ],
          },
        });
        return;
      }
      if (req.type === "get_vcs_diff") {
        reply({
          spec_label: "Working copy (@)",
          files: [
            {
              path: "src/lib.rs",
              additions: 12,
              deletions: 2,
              hunks: [
                {
                  header: "@@ -1,2 +1,12 @@",
                  lines: Array.from({ length: 40 }, (_, i) => ({
                    kind: "add",
                    new_line: i + 1,
                    text: `pub const LINE_${i + 1}: usize = ${i + 1};`,
                  })),
                },
              ],
            },
          ],
        });
        return;
      }
      if (req.type === "get_job_output") {
        reply({
          handle: req.handle,
          stream: req.stream,
          content: Array.from(
            { length: 80 },
            (_, i) => `[${req.stream}] log line ${i + 1}`,
          ).join("\n"),
          is_complete: true,
        });
        return;
      }
      if (req.type === "search_session_files") {
        reply({ entries: [{ path: "src/app.ts", kind: "file" }] });
        return;
      }
      if (req.type === "set_title") {
        if (failNextRename) {
          failNextRename = false;
          fail("rename_failed", "Daemon rejected title");
          return;
        }
        activeSessions = activeSessions.map((s) =>
          s.session_key === req.session_key
            ? { ...s, title: String(req.title) }
            : s,
        );
        reply({ applied: true });
        return;
      }
      if (req.type === "check_local_path") {
        reply({
          exists: req.path === "/work/alpha",
          is_dir: req.path === "/work/alpha",
          canonical_path: req.path === "/work/alpha" ? "/work/alpha" : null,
        });
        return;
      }
      if (req.type === "reveal_in_finder") {
        reply({ applied: true });
        return;
      }
      if (req.type === "archive_session") {
        const target = activeSessions.find(
          (s) => s.session_key === req.session_key,
        )!;
        activeSessions = activeSessions.filter(
          (s) => s.session_key !== req.session_key,
        );
        const archivedEntry = {
          undo_token: "undo-" + target.session_key,
          session_key: target.session_key,
          host_id: target.host_id,
          session_id: target.session_id,
          project_path: target.project_path,
          project_name: target.project_name,
          title: target.title,
          archived_at_ms: Date.now(),
          stop_outcome: "stopped",
        };
        archivedRecent = [archivedEntry, ...archivedRecent];
        reply({
          accepted: true,
          archived: archivedEntry,
          sessions: activeSessions,
          archived_recent: archivedRecent,
        });
        return;
      }
      if (req.type === "undo_archive_session") {
        const entry = archivedRecent.find(
          (a) => a.undo_token === req.undo_token,
        )!;
        archivedRecent = archivedRecent.filter(
          (a) => a.undo_token !== req.undo_token,
        );
        const restored = {
          ...session,
          session_key: String(entry.session_key),
          session_id: String(entry.session_id),
          host_id: String(entry.host_id),
          remote_host_label: String(entry.host_id).startsWith("ssh:")
            ? String(entry.host_id).slice(4)
            : null,
          project_path: String(entry.project_path),
          project_name: String(entry.project_name),
          title: String(entry.title),
          lifecycle: "stopped",
        };
        activeSessions = [...activeSessions, restored];
        reply({
          restored_session: restored,
          sessions: activeSessions,
          archived_recent: archivedRecent,
        });
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  const composer = p.locator("[data-composer]");

  // 1. Sidebar draft indicator appears on unsent draft and clears when emptied.
  const alphaRow = p.locator(".session", { hasText: "Alpha Session" });
  await expect(alphaRow.locator("[data-draft-indicator]")).toHaveCount(0);
  await composer.fill("Unsent work in Alpha");
  await expect(alphaRow.locator("[data-draft-indicator]")).toBeVisible();

  // 2. Native notifications for unattended interview (no duplicate on replay!), failure, and completion + click-to-focus!
  const emitRemoteActivity = (activity: Record<string, unknown>) => {
    activeSessions = activeSessions.map((s) =>
      s.session_key === "ssh:prod:b" ? { ...s, activity } : s,
    );
    emit({
      type: "sessions_updated",
      sessions: activeSessions,
      archived_recent: archivedRecent,
    });
  };
  emitRemoteActivity({
    turn_in_flight: false,
    waiting_interrogative: {
      id: "int-1",
      kind: "permission",
      summary: "Allow deploy?",
    },
    unread_completion: false,
    discreet_error: null,
  });
  // Replay exact same sessions_updated -> MUST NOT duplicate!
  emitRemoteActivity({
    turn_in_flight: false,
    waiting_interrogative: {
      id: "int-1",
      kind: "permission",
      summary: "Allow deploy?",
    },
    unread_completion: false,
    discreet_error: null,
  });
  emitRemoteActivity({
    turn_in_flight: false,
    waiting_interrogative: null,
    unread_completion: false,
    error_domains: { turn: "connection_reset" },
    discreet_error: "connection_reset",
  });
  emitRemoteActivity({
    turn_in_flight: true,
    waiting_interrogative: null,
    unread_completion: false,
    discreet_error: null,
  });
  emitRemoteActivity({
    turn_in_flight: false,
    waiting_interrogative: null,
    last_completed_turn_id: "turn-1",
    unread_completion: true,
    discreet_error: null,
  });

  const notifKinds = await p.evaluate(() =>
    (
      window as unknown as {
        __notifs: Array<{ kind: string; sessionKey: string }>;
      }
    ).__notifs.map((n) => `${n.kind}:${n.sessionKey}`),
  );
  expect(notifKinds).toEqual([
    "interview:ssh:prod:b",
    "failure:ssh:prod:b",
    "completed:ssh:prod:b",
  ]);

  // Click notification -> focuses ssh:prod:b and measures fast session-switch paint!
  const switchStart = Date.now();
  await p.evaluate(() => {
    (
      window as unknown as { __notifs: Array<{ click: () => void }> }
    ).__notifs[0].click();
  });
  await expect(p.locator(".session.chosen")).toContainText("Beta Remote");
  await expect(p.locator('[data-turn="ssh:prod:b-t-0"]')).toBeVisible();
  expect(Date.now() - switchStart).toBeLessThan(800);

  // Switch back to Alpha Session -> Alpha's draft + sidebar indicator preserved!
  await alphaRow.click();
  await expect(composer).toHaveText("Unsent work in Alpha");
  await expect(alphaRow.locator("[data-draft-indicator]")).toBeVisible();

  // 3. Double-click session title to rename: Escape cancels, failed RPC retains old title, Enter commits!
  const gammaTitle = p
    .locator(".session", { hasText: "Gamma Session" })
    .locator(".session-title");
  await gammaTitle.dblclick();
  const renameInput = p.locator("[data-rename-session]");
  await expect(renameInput).toBeFocused();
  await renameInput.fill("Cancelled Title");
  await renameInput.press("Escape");
  await expect(p.locator(".session", { hasText: "Gamma Session" })).toBeVisible();
  expect(calls.filter((c) => c.type === "set_title")).toHaveLength(0);

  failNextRename = true;
  await gammaTitle.dblclick();
  await p.locator("[data-rename-session]").fill("Rejected Title");
  await p.locator("[data-rename-session]").press("Enter");
  await expect(p.locator(".session", { hasText: "Gamma Session" })).toBeVisible();

  await gammaTitle.dblclick();
  await p.locator("[data-rename-session]").fill("Gamma Renamed");
  await p.locator("[data-rename-session]").press("Enter");
  await expect(p.locator(".session", { hasText: "Gamma Renamed" })).toBeVisible();

  // 4. Project heading context menu: local offers Reveal in Finder + Copy Project Path; SSH offers only Copy Project Path!
  await p
    .locator(".project-head", { hasText: "alpha" })
    .click({ button: "right" });
  const projCtx = p.locator("[data-project-context-menu]");
  await expect(projCtx.locator("[data-reveal-finder]")).toBeVisible();
  await projCtx.locator("[data-copy-project-path]").click();
  expect(
    await p.evaluate(
      () => (window as unknown as { __copiedText?: string }).__copiedText,
    ),
  ).toBe("/work/alpha");

  await p
    .locator(".project-head", { hasText: "beta" })
    .click({ button: "right" });
  await expect(
    p.locator("[data-project-context-menu] [data-copy-project-path]"),
  ).toBeVisible();
  await expect(
    p.locator("[data-project-context-menu] [data-reveal-finder]"),
  ).toHaveCount(0);
  await p.keyboard.press("Escape");

  // 5. Cmd+Shift+T restores most recently archived session first, and repeated use walks back LIFO!
  await p.getByTitle("Archive Beta Remote").click();
  await p.getByTitle("Archive Gamma Renamed").click();
  await expect(p.locator(".session")).toHaveCount(1);

  await p.keyboard.press("Meta+Shift+KeyT");
  await expect(p.locator(".session.chosen")).toContainText("Gamma Renamed");
  await p.keyboard.press("Meta+Shift+KeyT");
  await expect(p.locator(".session.chosen")).toContainText("Beta Remote");

  // Return to Alpha Session for workbench + nested Escape verification!
  await p.locator(".session", { hasText: "Alpha Session" }).click();

  // 6. Workbench: open Diff + Job tabs, single-write resizer drag + double-click reset, double-click tabbar maximize/restore, and per-pane scroll memory!
  await p.locator("[data-toggle-drawer]").click();
  await p.locator('[data-rs-action="review"]').click();
  await p.locator('[data-tab-id="jj"] .rs-tab-btn').dblclick();
  await p.locator("[data-overview-trigger]").click();
  await p.getByText(/^Finished \(/).click();
  await p.locator('[data-overview-popover] [data-overview-item^="job:"]').first().click();
  await expect(p.locator(".rs-tab")).toHaveCount(2);

  await p.locator("[data-overview-close]").click();

  // Count localStorage writes during split resizer drag -> 0 during pointermove, 1 on pointerup!
  const dragWriteStats = await p.evaluate(() => {
    let writesDuringMove = 0;
    let writesOnRelease = 0;
    let phase: "move" | "up" = "move";
    const origSet = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k: string, v: string) {
      if (k.startsWith("pt:workbench:")) {
        if (phase === "move") writesDuringMove += 1;
        else writesOnRelease += 1;
      }
      return origSet.call(this, k, v);
    };
    try {
      const div = document.querySelector<HTMLElement>("[data-workbench-resizer]")!;
      const r = div.getBoundingClientRect();
      div.dispatchEvent(
        new PointerEvent("pointerdown", {
          clientX: r.left,
          bubbles: true,
          cancelable: true,
        }),
      );
      for (let step = 1; step <= 5; step += 1) {
        window.dispatchEvent(
          new PointerEvent("pointermove", {
            clientX: r.left - step * 18,
            bubbles: true,
          }),
        );
      }
      phase = "up";
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          clientX: r.left - 90,
          bubbles: true,
        }),
      );
    } finally {
      Storage.prototype.setItem = origSet;
    }
    return { writesDuringMove, writesOnRelease };
  });
  expect(dragWriteStats.writesDuringMove).toBe(0);
  expect(dragWriteStats.writesOnRelease).toBe(1);

  // Double-click resizer resets split width to default!
  await p.locator("[data-workbench-resizer]").dblclick();

  // Maximize right sidebar via zoom button, then restore split!
  await p.locator("[data-right-sidebar-zoom]").click();
  await expect(p.locator("[data-workbench]")).toHaveAttribute(
    "data-workbench-layout",
    "full",
  );
  await p.locator("[data-right-sidebar-zoom]").click();
  await expect(p.locator("[data-workbench]")).toHaveAttribute(
    "data-workbench-layout",
    "split",
  );
  await expect(composer).toHaveText("Unsent work in Alpha");

  // Per-pane scroll memory for Job stdout across stream switch and session switch!
  const jobPre = p.locator('[data-job-scroller="stdout"]');
  await jobPre.evaluate((el) => {
    el.scrollTop = 145;
    el.dispatchEvent(new Event("scroll"));
  });
  await p.locator('[data-pane="job:j1"] button', { hasText: "stderr" }).click();
  await expect(p.locator('[data-job-scroller="stderr"]')).toBeVisible();
  await p.locator(".session", { hasText: "Beta Remote" }).click();
  await p.locator(".session", { hasText: "Alpha Session" }).click();
  expect(
    Math.abs((await p.locator('[data-job-scroller="stdout"]').evaluate((el) => el.scrollTop)) - 145),
  ).toBeLessThan(8);

  // 7. Nested Escape chain: picker -> find -> @file suggestions -> finally active turn cancel (exact count = 1)!
  const cancelsBefore = calls.filter((c) => c.type === "cancel_turn").length;
  await composer.click();
  await p.keyboard.press("Meta+KeyP");
  await expect(p.getByRole("dialog", { name: "Open project" })).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(p.getByRole("dialog")).toHaveCount(0);
  expect(calls.filter((c) => c.type === "cancel_turn")).toHaveLength(cancelsBefore);

  await p.locator('[data-pane="chat"]').click({ position: { x: 14, y: 14 } });
  await p.keyboard.press("Meta+KeyF");
  await expect(p.locator("[data-find-bar]")).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(p.locator("[data-find-bar]")).toHaveCount(0);
  expect(calls.filter((c) => c.type === "cancel_turn")).toHaveLength(cancelsBefore);

  await composer.click();
  await p.keyboard.type(" @app");
  await expect(p.locator(".suggestions button")).toHaveCount(1);
  await p.keyboard.press("Escape");
  await expect(p.locator(".suggestions")).toHaveCount(0);
  expect(calls.filter((c) => c.type === "cancel_turn")).toHaveLength(cancelsBefore);

  // Final Escape with zero transient UI cancels the active turn exactly once!
  await p.keyboard.press("Escape");
  await expect
    .poll(() => calls.filter((c) => c.type === "cancel_turn").length)
    .toBe(cancelsBefore + 1);
});

test("REQ-012: delayed first-send ack, explicit effort/title on create, and send failure draft preservation", async ({
  page: p,
}) => {
  const calls: Record<string, unknown>[] = [];
  const mirroredDrafts: Record<string, unknown> = {};
  let failPostAckRefresh = true;
  let holdFirstSend = true;
  let releaseFirstSend = () => {};
  let createdCount = 0;
  const bootSessions: Array<Record<string, unknown>> = [
    {
      ...session,
      project_path: "/work/atlas",
      project_name: "atlas",
    },
  ];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: bootSessions,
          archived_recent: [],
          slash_commands: [{ canonical: "/model", aliases: [] }],
          hosts: [],
          client_store: { prompt_drafts: mirroredDrafts },
        });
        return;
      }
      if (req.type === "put_client_store_entry") {
        if (req.namespace === "prompt_drafts") {
          if (req.value == null) delete mirroredDrafts[String(req.key)];
          else mirroredDrafts[String(req.key)] = req.value;
        }
        reply({ applied: true });
        return;
      }
      if (req.type === "create_session") {
        createdCount += 1;
        const realKey = `local:real-${createdCount}`;
        const createdSession = {
          ...session,
          session_key: realKey,
          session_id: `real-${createdCount}`,
          title: req.title || "Real",
          project_path: req.project_path,
          project_name: "atlas",
        };
        bootSessions.push(createdSession);
        reply({ session: createdSession });
        return;
      }
      if (req.type === "send_prompt") {
        if (req.session_key === "local:real-1" && holdFirstSend) {
          releaseFirstSend = () =>
            reply({
              client_draft_id: req.client_draft_id,
              disposition: "accepted",
            });
          return;
        }
        if (req.session_key === "local:real-2") {
          ws.send(
            JSON.stringify({
              id,
              res: {
                ok: false,
                error: { code: "send_failed", message: "daemon offline" },
              },
            }),
          );
          return;
        }
        reply({
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        });
        return;
      }
      if (req.type === "subscribe_session") {
        if (
          req.session_key === "local:real-1" &&
          failPostAckRefresh &&
          calls.some(
            (c) => c.type === "send_prompt" && c.session_key === "local:real-1",
          )
        ) {
          failPostAckRefresh = false;
          ws.send(
            JSON.stringify({
              id,
              res: {
                ok: false,
                error: { code: "offline", message: "refresh failed" },
              },
            }),
          );
          return;
        }
        reply({
          ...view,
          session_key: req.session_key,
          catalog: {
            models: [
              {
                locator: "openai/gpt-5.4",
                provider: "openai",
                reasoning_efforts: ["low", "medium", "high"],
                default_reasoning_effort: "medium",
              },
            ],
            facets: [{ name: "execute", description: "Execute" }],
            mcp_servers: [],
          },
        });
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  const composer = p.locator("[data-composer]");
  await expect(composer).toBeVisible();

  // 1. Create a lazy draft, rename it explicitly, and pick an explicit reasoning effort!
  await composer.click();
  await p.keyboard.press("Alt+KeyN");
  await expect(p.locator("[data-composer-project]")).toBeVisible();

  // Rename draft title via double-click in sidebar
  const draftTitle = p
    .locator(".session", { hasText: "New conversation" })
    .locator(".session-title")
    .first();
  await draftTitle.dblclick();
  const titleInput = p.locator("[data-rename-session]");
  await expect(titleInput).toBeVisible();
  await titleInput.fill("Explicit Draft Title");
  await titleInput.press("Enter");

  // Pick explicit model and reasoning effort via model + inline Thinking effort pills
  await p.locator('[data-popup-trigger="model"]').click();
  await p
    .locator('[data-session-popup="model"] .pop-item', {
      hasText: "openai/gpt-5.4",
    })
    .hover();
  await p
    .locator('[data-session-popup="model"] [data-effort-option="high"]')
    .click();

  // Send first prompt (delayed ack), then type a second draft on promoted real-1!
  await composer.click();
  await composer.fill("Already accepted first prompt");
  await composer.press("Enter");
  await expect
    .poll(() => calls.find((c) => c.type === "create_session"))
    .toBeTruthy();
  const createReq = calls.find((c) => c.type === "create_session");
  expect(createReq?.title).toBe("Explicit Draft Title");
  expect(createReq?.reasoning_effort).toBe("high");

  await expect
    .poll(() =>
      calls.some(
        (c) => c.type === "send_prompt" && c.session_key === "local:real-1",
      ),
    )
    .toBe(true);
  await composer.fill("Write this next");
  // Wait for 160ms mirror debounce
  await p.waitForTimeout(240);
  // Release first-send acceptance; post-ack subscribe_session fails!
  holdFirstSend = false;
  releaseFirstSend();
  await expect
    .poll(() =>
      calls.filter(
        (c) =>
          c.type === "subscribe_session" && c.session_key === "local:real-1",
      ).length,
    )
    .toBeGreaterThanOrEqual(2);

  // Second draft must survive in composer, localStorage, mirrored store, and after reload!
  await expect(composer).toHaveText("Write this next");
  const stored = await p.evaluate(() =>
    localStorage.getItem("pt:draft:local:real-1"),
  );
  expect(stored).toContain("Write this next");
  expect(JSON.stringify(mirroredDrafts["local:real-1"] ?? "")).toContain(
    "Write this next",
  );
  await p.reload();
  await p.locator(".session", { hasText: "Explicit Draft Title" }).first().click();
  await expect(composer).toHaveText("Write this next");

  // 2. When first send fails with empty promoted composer, failed prompt is restored directly into mounted composer!
  await composer.click();
  await p.keyboard.press("Alt+KeyN");
  await expect(p.locator("[data-composer-project]")).toBeVisible();
  await composer.fill("Recover me on failure");
  await composer.press("Enter");
  await expect(composer).toHaveText("Recover me on failure");
});

test("REQ-012: lag recovery preserves terminal delta, handles repeated lag, stale bootstrap, session switch, and retry", async ({
  page: p,
}) => {
  const calls: Record<string, unknown>[] = [];
  let emit = (_ev: unknown) => {};
  let holdSub = false;
  const heldSubs: Array<() => void> = [];
  let holdBoot = false;
  const heldBoots: Array<() => void> = [];
  let failNextSub = false;
  let writerBootTitle = "Writer";

  const runningTurn = {
    ...turn,
    turn_id: "t-lag",
    user_prompt: { text: "Run lag test" },
    completion: { state: "in_progress", started_at_ms: Date.now() },
    final_answer_markdown: null,
  };
  const doneTurn = {
    ...runningTurn,
    completion: { state: "completed_collapsed", duration_ms: 1200 },
    final_answer_markdown: "Final lag-safe answer.",
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        const sendBoot = () =>
          reply({
            sessions: [
              session,
              {
                ...session,
                session_key: "local:b",
                session_id: "b",
                title: writerBootTitle,
              },
            ],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        if (holdBoot) {
          heldBoots.push(sendBoot);
          return;
        }
        sendBoot();
        return;
      }
      if (req.type === "subscribe_session") {
        if (failNextSub) {
          failNextSub = false;
          ws.send(
            JSON.stringify({
              id,
              res: {
                ok: false,
                error: { code: "temp_error", message: "transient lag fail" },
              },
            }),
          );
          return;
        }
        const sendSub = () =>
          reply({
            ...view,
            session_key: req.session_key,
            transcript:
              req.session_key === "local:a" ? [turn, runningTurn] : [turn],
          });
        if (holdSub && req.session_key === "local:a") {
          heldSubs.push(sendSub);
          return;
        }
        sendSub();
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  await expect(p.locator("[data-composer]")).toBeVisible();

  // 1. Hold lag recovery snapshot + bootstrap, deliver terminal delta + newer sessions_updated, then release stale snapshot & bootstrap!
  holdSub = true;
  holdBoot = true;
  emit({ type: "bridge_lagged" });
  await expect.poll(() => heldSubs.length).toBe(1);
  await expect.poll(() => heldBoots.length).toBe(1);

  emit({
    type: "session_turn_delta",
    session_key: "local:a",
    turn: doneTurn,
    queued_inputs: [],
    fyi_updates: [],
  });
  await expect(p.getByText("Final lag-safe answer.")).toBeVisible();

  emit({
    type: "sessions_updated",
    sessions: [
      session,
      {
        ...session,
        session_key: "local:b",
        session_id: "b",
        title: "Writer Updated",
      },
    ],
    archived_recent: [],
  });
  await expect(p.locator(".session", { hasText: "Writer Updated" })).toBeVisible();

  // Release stale snapshot & stale bootstrap -> neither final answer nor updated sidebar title may disappear!
  holdSub = false;
  holdBoot = false;
  heldSubs.shift()?.();
  heldBoots.shift()?.();
  await p.waitForTimeout(200);
  await expect(p.getByText("Final lag-safe answer.")).toBeVisible();
  await expect(p.locator(".session", { hasText: "Writer Updated" })).toBeVisible();

  // 2. Repeated lag while first recovery is in flight + session switch mid-recovery!
  writerBootTitle = "Writer Updated";
  holdSub = true;
  emit({ type: "bridge_lagged" });
  await expect.poll(() => heldSubs.length).toBe(1);
  emit({ type: "bridge_lagged" });
  holdSub = false;
  // Switch to local:b while first recovery is releasing!
  await p.locator(".session", { hasText: "Writer Updated" }).click();
  heldSubs.shift()?.();
  await expect
    .poll(() =>
      calls.filter(
        (c) => c.type === "subscribe_session" && c.session_key === "local:b",
      ).length,
    )
    .toBeGreaterThanOrEqual(1);

  // 3. Retry after failed lag recovery clears failure toast!
  failNextSub = true;
  emit({ type: "bridge_lagged" });
  await expect(p.locator(".toast.error")).toContainText("Bridge lagged; retrying sync");
  await expect(p.locator(".toast.error")).toHaveCount(0, { timeout: 5000 });
});

test("REQ-013: bottom-follow pinning, reading stability, delayed send scroll, and live/completed/reopened parity", async ({
  page: p,
}) => {
  const calls: Record<string, unknown>[] = [];
  let emit = (_ev: unknown) => {};
  let holdSend = false;
  let releaseSend = () => {};

  const tallProse = Array.from(
    { length: 36 },
    (_, i) => `History paragraph ${i + 1}: steady anchor text for reading tests.`,
  ).join("\n\n");

  const historyTurn = {
    ...turn,
    turn_id: "t-hist",
    user_prompt: { text: "Earlier long history turn" },
    final_answer_markdown: tallProse,
  };

  const cancelledTurn = {
    ...turn,
    turn_id: "t-cancel",
    user_prompt: { text: "Cancelled task" },
    pre_answer_prose: ["Starting work before cancel"],
    completion: {
      state: "cancelled",
      reason: "Operator pressed Escape",
      duration_ms: 4200,
    },
    final_answer_markdown: null,
  };

  const failedTurn = {
    ...turn,
    turn_id: "t-fail",
    user_prompt: { text: "Failing task" },
    pre_answer_prose: ["Trying upstream API"],
    completion: {
      state: "failed",
      error_message: "upstream rate limit",
      duration_ms: 3100,
    },
    final_answer_markdown: null,
  };

  const noProseTurn = {
    ...turn,
    turn_id: "t-nopro",
    user_prompt: { text: "Silent tool-only turn" },
    activity_groups: [
      {
        group_id: "g-silent",
        kind: "read",
        label: "Read 1 file",
        items: [
          {
            tool_name: "file_read",
            tool_use_id: "tu-silent-1",
            input_json: { path: "README.md" },
            summary_label: "Read README.md",
            output_text: "ok",
            status: "ok",
          },
        ],
      },
    ],
    completion: { state: "completed_collapsed", duration_ms: 1800 },
    final_answer_markdown: null,
  };

  const tallActivityProse = Array.from(
    { length: 42 },
    (_, i) => `Expanded live step ${i + 1}: detailed progress output line.`,
  ).join("\n\n");

  const liveTurn: Record<string, unknown> = {
    ...turn,
    turn_id: "t-live",
    user_prompt: { text: "Run tall live turn" },
    pre_answer_prose: [tallActivityProse],
    activity_groups: [
      {
        group_id: "g-live",
        kind: "read",
        label: "Read 3 files",
        items: [
          {
            tool_name: "file_read",
            tool_use_id: "tu-live-1",
            input_json: { path: "src/lib.rs" },
            summary_label: "Read src/lib.rs",
            output_text: Array.from(
              { length: 24 },
              (_, i) => `line ${i + 1}: fn main() {}`,
            ).join("\n"),
            status: "ok",
          },
        ],
      },
    ],
    content_order: [{ prose_index: 0 }, { group_id: "g-live" }],
    completion: { state: "in_progress", started_at_ms: Date.now() - 2000 },
    final_answer_markdown: null,
  };

  let currentTranscript: unknown[] = [
    historyTurn,
    cancelledTurn,
    failedTurn,
    noProseTurn,
    liveTurn,
  ];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [
            session,
            {
              ...session,
              session_key: "local:b",
              session_id: "b",
              title: "Other Session",
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({
          ...view,
          session_key: req.session_key,
          transcript:
            req.session_key === "local:a" ? currentTranscript : [historyTurn],
        });
        return;
      }
      if (req.type === "send_prompt") {
        const done = () =>
          reply({
            client_draft_id: req.client_draft_id,
            disposition: "accepted",
          });
        if (holdSend && req.session_key === "local:a") {
          releaseSend = done;
          return;
        }
        done();
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  const thread = p.locator('[data-pane="chat"] .thread');
  const composer = p.locator("[data-composer]");
  await expect(composer).toBeVisible();

  const bottomGap = () =>
    thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);

  // 1. At bottom before action: live activity is visible while running and stays pinned at bottom (gap ~ 0, no jump button)!
  await expect.poll(bottomGap).toBeLessThan(3);
  const liveDuration = p.locator('[data-turn="t-live"] .duration');
  await expect(p.locator('[data-turn="t-live"] .activity')).toBeVisible();
  await expect.poll(bottomGap).toBeLessThan(3);
  await expect(p.locator("[data-jump-latest]")).toHaveCount(0);

  // 2. Collapse & re-expand via keyboard Enter -> still pinned at bottom!
  await liveDuration.focus();
  await p.keyboard.press("Enter");
  await expect(p.locator('[data-turn="t-live"] .activity')).toHaveCount(0);
  await p.keyboard.press("Enter");
  await expect(p.locator('[data-turn="t-live"] .activity')).toBeVisible();
  await expect.poll(bottomGap).toBeLessThan(3);
  await expect(p.locator("[data-jump-latest]")).toHaveCount(0);

  // 3. Expand nested <details> inside live activity -> stays pinned at bottom!
  const nestedSummary = p
    .locator('[data-turn="t-live"] .activity details summary')
    .first();
  await nestedSummary.click();
  await expect.poll(bottomGap).toBeLessThan(3);
  await expect(p.locator("[data-jump-latest]")).toHaveCount(0);

  // 4. Incoming streaming prose + viewport resize + async image load -> stays pinned at bottom!
  const streamingTurn = {
    ...liveTurn,
    final_answer_markdown:
      "Live answer line 1.\n\n" +
      Array.from({ length: 12 }, (_, i) => `Streaming paragraph ${i + 1}.`).join(
        "\n\n",
      ),
  };
  emit({
    type: "session_turn_delta",
    session_key: "local:a",
    turn: streamingTurn,
    queued_inputs: [],
    fyi_updates: [],
  });
  await expect(
    p.locator('[data-turn="t-live"] .answer-wrap .markdown'),
  ).toContainText("Streaming paragraph 12.");
  await expect.poll(bottomGap).toBeLessThan(3);

  // Simulate an async image load inside the live turn growing content height by 260px
  await p.locator('[data-turn="t-live"]').evaluate((art) => {
    const img = document.createElement("img");
    img.style.display = "block";
    img.style.width = "320px";
    img.style.height = "260px";
    art.appendChild(img);
    img.dispatchEvent(new Event("load", { bubbles: false }));
  });
  await expect.poll(bottomGap).toBeLessThan(3);
  await expect(p.locator("[data-jump-latest]")).toHaveCount(0);

  await p.setViewportSize({ width: 920, height: 680 });
  await expect.poll(bottomGap).toBeLessThan(3);
  await p.setViewportSize({ width: 1280, height: 800 });
  await expect.poll(bottomGap).toBeLessThan(3);

  // 5. Final collapse -> collapses activity, shows final answer, stays pinned at bottom!
  const completedTurn = {
    ...liveTurn,
    completion: { state: "completed_collapsed", duration_ms: 5400 },
    final_answer_markdown: "Final confirmed answer after collapse.",
  };
  currentTranscript = [
    historyTurn,
    cancelledTurn,
    failedTurn,
    noProseTurn,
    completedTurn,
  ];
  emit({
    type: "session_turn_delta",
    session_key: "local:a",
    turn: completedTurn,
    queued_inputs: [],
    fyi_updates: [],
  });
  await expect(
    p.locator('[data-turn="t-live"] .markdown'),
  ).toContainText("Final confirmed answer after collapse.");
  await expect(p.locator('[data-turn="t-live"] .activity')).toHaveCount(0);
  await expect.poll(bottomGap).toBeLessThan(3);

  // Verify cancelled, failed, and no-prose turns are legible in live state and match reopened state!
  const checkEdgeTurns = async () => {
    await expect(p.locator('[data-turn="t-cancel"] .duration')).toContainText(
      "Turn cancelled · Operator pressed Escape",
    );
    await expect(p.locator('[data-turn="t-fail"] .duration')).toContainText(
      "Turn failed · upstream rate limit",
    );
    await expect(p.locator('[data-turn="t-nopro"] .duration')).toBeVisible();
    await expect(p.locator('[data-turn="t-nopro"] .answer-wrap')).toHaveCount(0);
    await expect(p.locator('[data-turn="t-live"] .activity')).toHaveCount(0);
    await expect(p.locator('[data-turn="t-live"] .markdown')).toContainText(
      "Final confirmed answer after collapse.",
    );
  };
  await checkEdgeTurns();
  await p.reload();
  await checkEdgeTurns();

  // 6. Scroll up to read earlier history -> passive updates keep anchor stable!
  const anchorPara = p.locator('[data-turn="t-hist"] .markdown p', {
    hasText: "History paragraph 10:",
  });
  await anchorPara.scrollIntoViewIfNeeded();
  await thread.hover();
  await p.mouse.wheel(0, -180);
  await expect(p.locator("[data-jump-latest]")).toBeVisible();
  const anchorTopBefore = await anchorPara.evaluate(
    (el) => el.getBoundingClientRect().top,
  );
  emit({
    type: "session_turn_delta",
    session_key: "local:a",
    turn: {
      ...completedTurn,
      final_answer_markdown:
        "Final confirmed answer after collapse.\n\nAppended passive update.",
    },
    queued_inputs: [],
    fyi_updates: [],
  });
  await p.waitForTimeout(180);
  const anchorTopAfter = await anchorPara.evaluate(
    (el) => el.getBoundingClientRect().top,
  );
  expect(Math.abs(anchorTopAfter - anchorTopBefore)).toBeLessThan(8);

  // 7. Send from earlier history via Enter resumes follow immediately, even with delayed ack!
  holdSend = true;
  await composer.fill("Resume follow via Enter");
  await composer.press("Enter");
  await expect.poll(bottomGap).toBeLessThan(3);
  await expect(p.locator("[data-jump-latest]")).toHaveCount(0);

  // Intentional scroll up while delayed send_prompt is still in flight must NOT be overridden when ack resolves!
  await thread.hover();
  await p.mouse.wheel(0, -600);
  await expect(p.locator("[data-jump-latest]")).toBeVisible();
  const scrolledTopBeforeAck = await thread.evaluate((el) => el.scrollTop);
  holdSend = false;
  releaseSend();
  await p.waitForTimeout(200);
  const scrolledTopAfterAck = await thread.evaluate((el) => el.scrollTop);
  expect(Math.abs(scrolledTopAfterAck - scrolledTopBeforeAck)).toBeLessThan(8);
  await expect(p.locator("[data-jump-latest]")).toBeVisible();

  // 8. Sending in another session (local:b) must NOT move local:a's saved scroll position!
  await p.locator(".session", { hasText: "Other Session" }).click();
  await composer.fill("Send in other session");
  await p.locator('.compose button[title="Send"], .compose button[aria-label="Send"]').first().click();
  await p.locator(".session", { hasText: "Reader" }).click();
  await expect(p.locator("[data-jump-latest]")).toBeVisible();
  const returnedTop = await thread.evaluate((el) => el.scrollTop);
  expect(Math.abs(returnedTop - scrolledTopBeforeAck)).toBeLessThan(12);
});

test("REQ-014: rejected first prompt preserved alongside second draft and partial creation config error yields one session", async ({
  page: p,
}) => {
  const calls: Record<string, unknown>[] = [];
  const mirroredDrafts: Record<string, unknown> = {};
  let releaseReject = () => {};
  let createdCount = 0;
  const bootSessions: Array<Record<string, unknown>> = [
    {
      ...session,
      project_path: "/work/atlas",
      project_name: "atlas",
    },
  ];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: bootSessions,
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          client_store: { prompt_drafts: mirroredDrafts },
        });
        return;
      }
      if (req.type === "put_client_store_entry") {
        if (req.namespace === "prompt_drafts") {
          if (req.value == null) delete mirroredDrafts[String(req.key)];
          else mirroredDrafts[String(req.key)] = req.value;
        }
        reply({ applied: true });
        return;
      }
      if (req.type === "create_session") {
        createdCount += 1;
        const realKey = `local:rej-${createdCount}`;
        const createdSession = {
          ...session,
          session_key: realKey,
          session_id: `rej-${createdCount}`,
          title: `Created ${createdCount}`,
          project_path: req.project_path,
          project_name: "atlas",
        };
        bootSessions.push(createdSession);
        if (createdCount === 2) {
          reply({
            session: createdSession,
            config_error: "failed to set reasoning effort: unsupported level",
          });
          return;
        }
        reply({ session: createdSession });
        return;
      }
      if (req.type === "send_prompt") {
        if (req.session_key === "local:rej-1") {
          releaseReject = () =>
            ws.send(
              JSON.stringify({
                id,
                res: {
                  ok: false,
                  error: { code: "rejected", message: "daemon rejected prompt" },
                },
              }),
            );
          return;
        }
        reply({
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({ ...view, session_key: req.session_key });
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  const composer = p.locator("[data-composer]");
  await expect(composer).toBeVisible();

  // 1. P1: Promote draft, type a second draft while first send is in flight, then reject first send!
  await composer.click();
  await p.keyboard.press("Alt+KeyN");
  await expect(p.locator("[data-composer-project]")).toBeVisible();
  await composer.fill("FIRST_REJECTED");
  await p.locator('.compose input[type="file"]').setInputFiles({
    name: "first.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ),
  });
  await expect(p.locator('.compose button[title="Remove image"]')).toHaveCount(
    1,
  );
  await composer.focus();
  await p.keyboard.press("Enter");
  await expect
    .poll(() =>
      calls.some(
        (c) => c.type === "send_prompt" && c.session_key === "local:rej-1",
      ),
    )
    .toBe(true);

  await composer.fill("Write this next");
  releaseReject();

  // Both the second draft AND the rejected-first-prompt recovery bar with error must be visible!
  await expect(composer).toHaveText("Write this next");
  await expect(p.locator("[data-rejected-first-prompt]")).toContainText(
    "daemon rejected prompt",
  );
  // Must NEVER auto-resend!
  expect(
    calls.filter(
      (c) => c.type === "send_prompt" && c.session_key === "local:rej-1",
    ),
  ).toHaveLength(1);

  // Switch away and back, then reload -> both drafts and error survive!
  await p.locator(".session", { hasText: "Reader" }).first().click();
  await p.locator(".session", { hasText: "Created 1" }).first().click();
  await expect(composer).toHaveText("Write this next");
  await expect(p.locator("[data-rejected-first-prompt]")).toBeVisible();

  await p.reload();
  await p.locator(".session", { hasText: "Created 1" }).first().click();
  await expect(composer).toHaveText("Write this next");
  await expect(p.locator("[data-rejected-first-prompt]")).toBeVisible();

  // Clicking Restore rejected prompt loads FIRST_REJECTED + image without auto-resending, and stashes "Write this next"!
  await p.locator("[data-restore-rejected-prompt]").click();
  await expect(composer).toHaveText("FIRST_REJECTED");
  await expect(p.locator('.compose button[title="Remove image"]')).toHaveCount(
    1,
  );
  await expect(p.locator("[data-stashed-draft]")).toBeVisible();
  expect(
    calls.filter(
      (c) => c.type === "send_prompt" && c.session_key === "local:rej-1",
    ),
  ).toHaveLength(1);

  // 2. P2: Partial creation config_error returns created identity, does NOT send prematurely, and retry creates zero extra sessions!
  await composer.click();
  await p.keyboard.press("Alt+KeyN");
  await expect(p.locator("[data-composer-project]")).toBeVisible();
  await composer.fill("Hold until config ok");
  await composer.press("Enter");

  await expect(p.locator(".compose .notice")).toContainText(
    "failed to set reasoning effort: unsupported level",
  );
  await expect(composer).toHaveText("Hold until config ok");
  expect(
    calls.filter(
      (c) => c.type === "send_prompt" && c.session_key === "local:rej-2",
    ),
  ).toHaveLength(0);
  expect(calls.filter((c) => c.type === "create_session")).toHaveLength(2);

  // Retry sends on the SAME single created session without spawning another daemon!
  await composer.focus();
  await p.keyboard.press("Enter");
  await expect
    .poll(() =>
      calls.filter(
        (c) => c.type === "send_prompt" && c.session_key === "local:rej-2",
      ).length,
    )
    .toBe(1);
  expect(calls.filter((c) => c.type === "create_session")).toHaveLength(2);
});

test("REQ-015: timestamp tooltips, prompt cache pill, right sidebar grouping/toggle, monospace jj diff + line comments, and model effort picker", async ({
  page: p,
}) => {
  const calls: Record<string, unknown>[] = [];
  const now = Date.now();
  const warmExpires = now + 210_000;

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [
            {
              ...session,
              warm_cache: {
                state: "warm",
                expires_at_ms: warmExpires,
                model: "openai/gpt-5.4",
              },
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({
          ...view,
          header: {
            ...view.header,
            active_model: "gpt-5.4",
            reasoning_effort: "medium",
          },
          catalog: {
            models: [
              {
                locator: "openai/gpt-5.4",
                provider: "openai",
                reasoning_efforts: ["low", "medium", "high"],
                default_reasoning_effort: "medium",
              },
              {
                locator: "anthropic/claude-4",
                provider: "anthropic",
                reasoning_efforts: ["medium", "high"],
              },
              {
                locator: "openai/o3-mini",
                provider: "openai",
                reasoning_efforts: ["low"],
              },
            ],
            facets: [{ name: "execute", description: "Execute" }],
            mcp_servers: [],
          },
          transcript: [
            {
              ...turn,
              turn_id: "t-ts-full",
              started_at_ms: now - 180_000,
              ended_at_ms: now - 120_000,
              user_prompt: {
                text: "Check timestamps",
                submitted_at: new Date(now - 180_000).toISOString(),
              },
            },
            {
              ...turn,
              turn_id: "t-ts-no-end",
              started_at_ms: now - 300_000,
              ended_at_ms: null,
              user_prompt: {
                text: "Check missing answer timestamp",
                submitted_at: null,
              },
              final_answer_markdown: "Reply without an assistant emitted_at.",
            },
          ],
          attached: {
            jobs: [
              {
                handle: "j-1",
                status: "running",
                command: "cargo test",
              },
            ],
            todos: [{ id: "td-1", content: "Ship polish", status: "in_progress" }],
            surfaces: [],
            flags: [],
            artifacts: [
              { artifact_key: "a1", path: "src/main.rs", title: "src/main.rs" },
            ],
          },
        });
        return;
      }
      if (req.type === "get_vcs_diff") {
        const isPrev =
          req.spec &&
          typeof req.spec === "object" &&
          (req.spec as { rev?: string }).rev === "@-";
        reply({
          spec_label: isPrev ? "Revision @-" : "Working copy (@)",
          files: [
            {
              path: "src/main.rs",
              additions: 1,
              deletions: 1,
              hunks: [
                {
                  header: "@@ -1,3 +1,3 @@",
                  lines: [
                    { kind: "ctx", old_line: 1, new_line: 1, text: "fn main() {" },
                    {
                      kind: "del",
                      old_line: 2,
                      new_line: null,
                      text: isPrev ? '  println!("prev-old");' : '  println!("old");',
                    },
                    {
                      kind: "add",
                      old_line: null,
                      new_line: 2,
                      text: isPrev ? '  println!("prev-new");' : '  println!("new");',
                    },
                    { kind: "ctx", old_line: 3, new_line: 3, text: "}" },
                  ],
                },
              ],
            },
          ],
        });
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  const composer = p.locator("[data-composer]");
  await expect(composer).toBeVisible();

  // 1. Relative timestamp hover tooltip shows exact full date/time, and missing ended_at_ms omits misleading answer timestamp!
  const msgTime = p.locator('[data-turn="t-ts-full"] time.msg-time').first();
  await expect(msgTime).toContainText("3m ago");
  const fullTitle = await msgTime.getAttribute("title");
  expect(fullTitle && fullTitle.length > 8).toBe(true);
  expect(await msgTime.getAttribute("datetime")).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  await expect(
    p.locator('[data-turn="t-ts-no-end"] .operator-meta time.msg-time'),
  ).toContainText("5m ago");
  await expect(
    p.locator('[data-turn="t-ts-no-end"] .answer-meta time.msg-time'),
  ).toHaveCount(0);

  // 2. Prompt cache estimation next to context info in composer lower-right!
  const cachePill = p.locator('[data-cache-status="warm"]');
  await expect(cachePill).toBeVisible();
  await expect(cachePill).toContainText(/\d+:\d{2}/);
  expect(await cachePill.getAttribute("title")).toContain("Prompt cache warm");

  // 3. Right sidebar opens and closes tabs cleanly!
  await p.locator("[data-toggle-drawer]").click();
  await p.locator('[data-rs-action="review"]').click();
  await expect(p.locator('[data-pane="jj"]')).toBeVisible();
  await p.locator('[data-tab-close="jj"]').click();
  await expect(p.locator('[data-pane="jj"]')).toHaveCount(0);

  // 4. Diff viewer: monospace jj revset input + inline line comment adds reference to composer!
  await p.locator("[data-toggle-drawer]").click();
  await p.locator('[data-rs-action="review"]').click();
  const revInput = p.locator(".jj-rev-input");
  await expect(revInput).toBeVisible();
  const fontFamily = await revInput.evaluate(
    (el) => getComputedStyle(el).fontFamily,
  );
  expect(fontFamily.toLowerCase()).toMatch(/mono|jetbrains|menlo|consolas/);

  // Comment on BOTH deleted old L2 and added new L2 -> distinct anchors, preserved indentation, and exact revisit!
  await p
    .locator('.diff-line.del [data-diff-comment-btn]')
    .first()
    .click({ force: true });
  const commentForm = p.locator("[data-diff-comment-form]");
  await expect(commentForm).toBeVisible();
  await commentForm.locator("textarea").fill("Why remove old?");
  await commentForm.locator('button[type="submit"]').click();
  await expect(commentForm).toHaveCount(0);

  await p
    .locator('.diff-line.add [data-diff-comment-btn]')
    .first()
    .click({ force: true });
  await expect(commentForm).toBeVisible();
  await commentForm.locator("textarea").fill("Use tracing instead of println");
  await commentForm.locator('button[type="submit"]').click();
  await expect(commentForm).toHaveCount(0);

  await expect(composer.locator(".chip")).toHaveCount(2);
  await expect(composer.locator(".chip").nth(0)).toContainText(
    "src/main.rs (old L2 · Working copy (@))",
  );
  await expect(composer.locator(".chip").nth(1)).toContainText(
    "src/main.rs (new L2 · Working copy (@))",
  );
  // Verify exact indentation preserved in localStorage draft!
  const draftJson = await p.evaluate(() =>
    localStorage.getItem("pt:draft:local:a"),
  );
  expect(draftJson).toContain('  println!(\\"old\\");');
  expect(draftJson).toContain('  println!(\\"new\\");');

  // Verify each chip's anchor resolves to its OWN exact side (del vs add) and NOT the other!
  const anchors = await p.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem("pt:draft:local:a") || "{}");
    const refs = (raw.parts || []).filter(
      (x: unknown) => typeof x === "object" && x !== null && "anchor" in x,
    );
    return refs.map((r: { anchor: string }) => {
      const node = document.querySelector(
        `[data-origin="${CSS.escape(r.anchor)}"]`,
      );
      return node?.getAttribute("data-diff-side") ?? null;
    });
  });
  expect(anchors).toEqual(["old", "new"]);

  // Changing revset to @- must NOT allow old @ anchors to match @- lines!
  await revInput.fill("@-");
  await p.locator('[data-pane="jj"] button.primary').click();
  await expect(p.locator('[data-pane="jj"]')).toContainText("Revision @-");
  const anchorsAfterRevChange = await p.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem("pt:draft:local:a") || "{}");
    const refs = (raw.parts || []).filter(
      (x: unknown) => typeof x === "object" && x !== null && "anchor" in x,
    );
    return refs.map((r: { anchor: string }) =>
      document.querySelector(`[data-origin="${CSS.escape(r.anchor)}"]`),
    );
  });
  expect(anchorsAfterRevChange).toEqual([null, null]);

  // 5. Model picker exposes reasoning effort cleanly via inline segmented strip; Enter selects model with its default_reasoning!
  await p.locator('[data-popup-trigger="model"]').click();
  await expect(p.locator("[data-effort-strip]").first()).toBeVisible();
  await expect(
    p.locator('[data-effort-strip] [aria-checked="true"]'),
  ).toHaveAttribute("data-effort-option", "medium");
  // Filter "claude-4" and press Enter -> selects claude-4 with its default_reasoning (null when unset on fixture).
  const modelFilter = p.locator('input[aria-label="Filter models"]');
  await modelFilter.fill("claude-4");
  await modelFilter.press("Enter");
  const enterCall = calls.filter((c) => c.type === "set_model").at(-1);
  expect(enterCall?.model).toBe("anthropic/claude-4");
  expect(enterCall?.reasoning_effort).toBeNull();

  // Switch to "o3-mini" via Enter -> selects o3-mini with null default_reasoning!
  await p.locator('[data-popup-trigger="model"]').click();
  await p.locator('input[aria-label="Filter models"]').fill("o3-mini");
  await p.locator('input[aria-label="Filter models"]').press("Enter");
  const enterIncompatCall = calls.filter((c) => c.type === "set_model").at(-1);
  expect(enterIncompatCall?.model).toBe("openai/o3-mini");
  expect(enterIncompatCall?.reasoning_effort).toBeNull();

  // 6. Narrow-width layout check (680x720): footer wraps cleanly without horizontal overflow!
  await p.setViewportSize({ width: 680, height: 720 });
  const footOverflow = await p.locator(".foot").evaluate(
    (el) => el.scrollWidth - el.clientWidth,
  );
  expect(footOverflow).toBeLessThanOrEqual(2);
});

test("REQ-016: edits and attachments typed while create_session is pending survive promotion through acceptance and rejection", async ({
  page: p,
}) => {
  const calls: Record<string, unknown>[] = [];
  let releaseCreate = () => {};
  let createdCount = 0;

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [
            {
              ...session,
              project_path: "/work/atlas",
              project_name: "atlas",
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "create_session") {
        createdCount += 1;
        const realKey = `local:slow-${createdCount}`;
        const sendCreated = () =>
          reply({
            session: {
              ...session,
              session_key: realKey,
              session_id: `slow-${createdCount}`,
              title: `Slow ${createdCount}`,
              project_path: req.project_path,
              project_name: "atlas",
            },
          });
        releaseCreate = sendCreated;
        return;
      }
      if (req.type === "send_prompt") {
        if (req.session_key === "local:slow-2") {
          ws.send(
            JSON.stringify({
              id,
              res: {
                ok: false,
                error: { code: "rejected", message: "rejected after slow create" },
              },
            }),
          );
          return;
        }
        reply({
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({ ...view, session_key: req.session_key });
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  const composer = p.locator("[data-composer]");
  await expect(composer).toBeVisible();

  // 1. Delayed create_session + edit + image attachment -> accepted!
  await composer.click();
  await p.keyboard.press("Alt+KeyN");
  await expect(p.locator("[data-composer-project]")).toBeVisible();
  await composer.fill("First while create pending");
  await composer.press("Enter");
  await expect
    .poll(() => calls.filter((c) => c.type === "create_session").length)
    .toBe(1);

  // Replace draft and attach image while create_session is still pending!
  await composer.fill("Write this next during create");
  await p.locator('.compose input[type="file"]').setInputFiles({
    name: "pending.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ),
  });
  await expect(p.locator('.compose button[title="Remove image"]')).toHaveCount(
    1,
  );

  releaseCreate();
  await expect
    .poll(() =>
      calls.some(
        (c) => c.type === "send_prompt" && c.session_key === "local:slow-1",
      ),
    )
    .toBe(true);
  await expect(composer).toHaveText("Write this next during create");
  await expect(p.locator('.compose button[title="Remove image"]')).toHaveCount(
    1,
  );

  // 2. Delayed create_session + edit -> rejected send_prompt preserves BOTH newer draft and rejected first prompt!
  await composer.click();
  await p.keyboard.press("Alt+KeyN");
  await expect(p.locator("[data-composer-project]")).toBeVisible();
  await composer.fill("Rejected first during slow create");
  await composer.press("Enter");
  await expect
    .poll(() => calls.filter((c) => c.type === "create_session").length)
    .toBe(2);
  await composer.fill("Newer draft kept on reject");
  releaseCreate();

  await expect(composer).toHaveText("Newer draft kept on reject");
  await expect(p.locator("[data-rejected-first-prompt]")).toContainText(
    "rejected after slow create",
  );
});

test("REQ-023: Polytoken themes follow config/variant, support user YAML + session switching, syntax highlighting, and diff roles", async ({
  page: p,
}) => {
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [session],
          archived_recent: [],
          slash_commands: [{ canonical: "/theme", aliases: [] }],
          hosts: [],
          configured_theme_id: "quiet-alloy",
          configured_theme_variant: "light",
          themes: [
            {
              id: "default",
              title: "Polytoken Default",
              source: "polytoken_builtin",
              tokens: { bg: "#0e0f12", fg: "#dcdcdc", accent: "#78c8ff", "syn-keyword": "#78a0ff" },
              dark_tokens: { bg: "#0e0f12", fg: "#dcdcdc", accent: "#78c8ff", "syn-keyword": "#78a0ff" },
              light_tokens: { bg: "#ffffff", fg: "#1e1e1e", accent: "#0064dc", "syn-keyword": "#0000b4" },
            },
            {
              id: "rose-pine",
              title: "Rose Pine",
              source: "polytoken_builtin",
              tokens: { bg: "#191724", fg: "#e0def4", accent: "#c4a7e7", "syn-keyword": "#3e8fb0" },
              dark_tokens: { bg: "#191724", fg: "#e0def4", accent: "#c4a7e7", "syn-keyword": "#3e8fb0" },
              light_tokens: { bg: "#faf4ed", fg: "#575279", accent: "#907aa9", "syn-keyword": "#286983" },
            },
            {
              id: "quiet-alloy",
              title: "Quiet Alloy",
              source: "polytoken_user",
              tokens: { bg: "#202022", fg: "#efede9", accent: "#e5c486", "syn-keyword": "#78a0ff" },
              dark_tokens: { bg: "#202022", fg: "#efede9", accent: "#e5c486", "syn-keyword": "#78a0ff" },
              light_tokens: {
                bg: "#fcfaf5",
                fg: "#302f2a",
                accent: "#a0442a",
                link: "#0050c8",
                "code-inline": "#820050",
                "syn-keyword": "#0000b4",
                "diff-add": "#007800",
                "diff-del": "#b40000",
              },
            },
          ],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({
          ...view,
          transcript: [
            {
              ...turn,
              turn_id: "t-theme",
              final_answer_markdown:
                'See [Polytoken docs](https://example.com) and run `cargo test`.\n\n```rust\n// verify syntax\npub fn answer() -> usize {\n    let msg = "ok";\n    42\n}\n```',
            },
          ],
        });
        return;
      }
      if (req.type === "get_vcs_diff") {
        reply({
          spec_label: "Working copy (@)",
          files: [
            {
              path: "src/lib.rs",
              additions: 1,
              deletions: 1,
              hunks: [
                {
                  header: "@@ -1,2 +1,2 @@",
                  lines: [
                    { kind: "del", old_line: 1, new_line: null, text: "let a = 1;" },
                    { kind: "add", old_line: null, new_line: 1, text: "let a = 2;" },
                  ],
                },
              ],
            },
          ],
        });
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  const shell = p.locator(".shell");
  await expect(shell).toHaveAttribute("data-theme", "quiet-alloy");
  await expect(shell).toHaveAttribute("data-variant", "light");
  const lightBg = await shell.evaluate((el) =>
    getComputedStyle(el).getPropertyValue("--bg").trim(),
  );
  expect(lightBg).toBe("#fcfaf5");

  // Syntax highlighting spans rendered inside fenced Rust code block while preserving exact plain text!
  const codeBlock = p.locator('[data-turn="t-theme"] pre code');
  await expect(codeBlock.locator(".tok-keyword")).toHaveCount(3);
  await expect(codeBlock.locator(".tok-comment")).toContainText("// verify syntax");
  await expect(codeBlock.locator(".tok-string")).toContainText('"ok"');
  await expect(codeBlock.locator(".tok-number")).toContainText("42");

  // Session theme switching via /theme command (theme + variant) and reset via Appearance modal!
  const composer = p.locator("[data-composer]");
  await composer.fill("/theme rose-pine");
  await composer.press("Enter");
  await expect(shell).toHaveAttribute("data-theme", "rose-pine");

  await composer.fill("/theme dark");
  await composer.press("Enter");
  await expect(shell).toHaveAttribute("data-variant", "dark");
  const roseDarkBg = await shell.evaluate((el) =>
    getComputedStyle(el).getPropertyValue("--bg").trim(),
  );
  expect(roseDarkBg).toBe("#191724");

  await p.getByRole("button", { name: "Settings" }).click();
  await expect(p.locator("[data-theme-reset]")).toBeVisible();
  await p.locator("[data-theme-reset]").click();
  await expect(shell).toHaveAttribute("data-theme", "quiet-alloy");
  await expect(shell).toHaveAttribute("data-variant", "light");
});

test("REQ-024: point-and-comment hotkey intercepts buttons inside open popups, and right sidebar sections scroll internally from bottom with responsive height", async ({
  page: p,
}) => {
  const calls: Record<string, unknown>[] = [];
  let emit: (event: unknown) => void = () => {};
  const artifacts = Array.from({ length: 20 }, (_, i) => ({
    artifact_key: `art-${i + 1}`,
    path: `src/file_${i + 1}.rs`,
    title: `file_${i + 1}.rs`,
  }));
  const jobs = Array.from({ length: 20 }, (_, i) => ({
    handle: `job-${i + 1}`,
    status: "completed",
    command: `task ${i + 1}`,
    label: `Job ${i + 1}`,
  }));

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [session],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({
          ...view,
          attached: {
            jobs,
            todos: [{ id: "t1", content: "Check sidebar", status: "pending" }],
            surfaces: [],
            flags: [],
            artifacts,
          },
        });
        return;
      }
      reply();
    });
  });

  await p.setViewportSize({ width: 1280, height: 1000 });
  await p.goto("/?pt_token=test");
  const composer = p.locator("[data-composer]");
  await expect(composer).toBeVisible();

  // 1. Open permissions popup, activate point-and-comment via dedicated hotkey Cmd+Opt+Shift+P, click a button inside popup -> intercepts instead of executing or creating a comment!
  await p.locator('[data-popup-trigger="permissions"]').click();
  const bypassBtn = p.locator(".pop-item", { hasText: "Bypass" }).first();
  await expect(bypassBtn).toBeVisible();

  await p.keyboard.press("Meta+Alt+Shift+KeyP");
  await expect(p.locator("body")).toHaveClass(/pointing/);
  await expect(bypassBtn).toBeVisible();

  await bypassBtn.click();
  // Normal button action MUST NOT have fired and non-annotatable popup controls MUST NOT open a comment editor.
  expect(
    calls.filter((c) => c.type === "set_permission_monitor"),
  ).toHaveLength(0);
  await expect(p.locator(".pin")).toHaveCount(0);
  await expect(composer.locator(".chip")).toHaveCount(0);

  // Exit pointing mode before interacting with Overview.
  await p.keyboard.press("Escape");
  await expect(p.locator("body")).not.toHaveClass(/pointing/);

  // Forty attachments are hidden from the transcript header and scrollable inside the Overview popover.
  await expect(p.locator(".workbench-launchers [data-open-pane]")).toHaveCount(0);
  await expect(p.locator("[data-wb-launcher-overflow]")).toHaveCount(0);
  await p.locator("[data-overview-trigger]").click();
  const overview = p.locator("[data-overview-popover]");
  await expect(overview).toBeVisible();
  await overview.getByText("Finished (20)").click();
  const lastJob = overview.locator('[data-overview-item="job:job-20"]');
  await lastJob.scrollIntoViewIfNeeded();
  await expect(lastJob).toBeInViewport();
  await p.setViewportSize({ width: 1100, height: 520 });
  await lastJob.scrollIntoViewIfNeeded();
  await expect(lastJob).toBeInViewport();

  emit({
    type: "session_attached_updated",
    session_key: "local:a",
    attached: {
      jobs: [
        ...jobs,
        {
          handle: "job-21",
          status: "running",
          command: "task 21",
          label: "Job 21",
        },
      ],
      todos: [{ id: "t1", content: "Check sidebar", status: "pending" }],
      surfaces: [],
      flags: [],
      artifacts,
    },
  });

  const newJob = overview.locator('[data-overview-item="job:job-21"]');
  await expect(lastJob).toBeVisible();
  await newJob.scrollIntoViewIfNeeded();
  await expect(newJob).toBeInViewport();
});

test("REQ-027: chrome bar keeps sidebar toggle, session history and quick navigate fixed in place", async ({
  page: p,
}) => {
  await p.goto("/?demo");
  const sidebar = p.locator(".sidebar");
  await expect(sidebar).toBeVisible();

  // The sidebar header no longer carries the app name or logo.
  await expect(sidebar).not.toContainText("Polytoken");
  await expect(sidebar.locator(".mark")).toHaveCount(0);

  // The top chrome bar is the window drag handle.
  await expect(p.locator(".topbar[data-tauri-drag-region]")).toBeVisible();

  const toggle = p.locator("[data-sidebar-toggle]");
  const back = p.locator("[data-nav-back]");
  const forward = p.locator("[data-nav-forward]");
  const quick = p.locator("[data-quick-nav]");
  const chosen = p.locator(".session.chosen");
  const pick = (title: string) =>
    sidebar.locator(".session", { hasText: title }).locator("button.fill");
  const sameBox = async (expected: {
    x: number;
    y: number;
    width: number;
    height: number;
  }) => {
    const actual = await toggle.boundingBox();
    expect(actual).not.toBeNull();
    expect(Math.abs(actual!.x - expected.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(actual!.y - expected.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(actual!.width - expected.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(actual!.height - expected.height)).toBeLessThanOrEqual(1);
  };

  await expect(back).toBeDisabled();
  await expect(forward).toBeDisabled();

  // Collapse then re-expand by clicking one fixed screen position twice.
  const box = await toggle.boundingBox();
  expect(box).not.toBeNull();
  const spot = { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
  await p.mouse.click(spot.x, spot.y);
  await expect(sidebar).toHaveCount(0);
  await sameBox(box!);
  await p.mouse.click(spot.x, spot.y);
  await expect(sidebar).toBeVisible();
  await sameBox(box!);

  // History follows session switches and re-enables both directions.
  await pick("Session recovery").click();
  await expect(chosen).toContainText("Session recovery");
  await expect(back).toBeEnabled();
  await pick("Cache invalidation").click();
  await expect(chosen).toContainText("Cache invalidation");
  await expect(forward).toBeDisabled();

  await back.click();
  await expect(chosen).toContainText("Session recovery");
  await expect(forward).toBeEnabled();
  await back.click();
  await expect(chosen).toContainText("Cold start regression");
  await expect(back).toBeDisabled();

  await forward.click();
  await expect(chosen).toContainText("Session recovery");
  await forward.click();
  await expect(chosen).toContainText("Cache invalidation");
  await expect(forward).toBeDisabled();

  await p.keyboard.press("Alt+ArrowLeft");
  await expect(chosen).toContainText("Session recovery");
  await p.keyboard.press("Alt+ArrowRight");
  await expect(chosen).toContainText("Cache invalidation");

  // Quick navigate opens the session switcher palette.
  await quick.click();
  const palette = p.getByRole("dialog");
  await expect(palette).toBeVisible();
  await expect(palette.getByRole("combobox", { name: "Search" })).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);

  // Right sidebar toggle sits in the topbar at a fixed position across expand/collapse.
  const drawerToggle = p.locator(".topbar [data-toggle-drawer]");
  await expect(p.locator("[data-right-sidebar]")).toHaveCount(0);
  await expect(drawerToggle).toBeVisible();
  const dBox = await drawerToggle.boundingBox();
  expect(dBox).not.toBeNull();
  const dSpot = { x: dBox!.x + dBox!.width / 2, y: dBox!.y + dBox!.height / 2 };
  await p.mouse.click(dSpot.x, dSpot.y);
  await expect(p.locator("[data-right-sidebar]")).toBeVisible();
  const dAfterExpand = await drawerToggle.boundingBox();
  expect(Math.abs(dAfterExpand!.x - dBox!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(dAfterExpand!.y - dBox!.y)).toBeLessThanOrEqual(1);
  await p.mouse.click(dSpot.x, dSpot.y);
  await expect(p.locator("[data-right-sidebar]")).toHaveCount(0);
  const dAfterCollapse = await drawerToggle.boundingBox();
  expect(Math.abs(dAfterCollapse!.x - dBox!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(dAfterCollapse!.y - dBox!.y)).toBeLessThanOrEqual(1);
});

test("REQ-030: archiving a launching draft is rejected and preserves the edited draft plus pending image through promotion", async ({
  page: p,
}) => {
  const calls: Array<Record<string, unknown>> = [];
  let releaseCreate: (() => void) | undefined;
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [
            {
              ...session,
              project_path: "/work/atlas",
              project_name: "atlas",
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "create_session") {
        releaseCreate = () =>
          reply({
            session: {
              ...session,
              session_key: "local:slow-1",
              session_id: "slow-1",
              title: "Slow 1",
              project_path: req.project_path,
              project_name: "atlas",
            },
          });
        return;
      }
      if (req.type === "send_prompt") {
        reply({
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({ ...view, session_key: req.session_key });
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  const composer = p.locator("[data-composer]");
  await expect(composer).toBeVisible();

  await composer.click();
  await p.keyboard.press("Alt+KeyN");
  await expect(p.locator("[data-composer-project]")).toBeVisible();
  await composer.fill("First while create pending");
  await composer.press("Enter");
  await expect
    .poll(() => calls.filter((c) => c.type === "create_session").length)
    .toBe(1);

  // Edit the draft and attach an image while create_session is still pending.
  await composer.fill("Stored second draft");
  await expect(composer).toHaveText("Stored second draft");
  await p.locator('.compose input[type="file"]').setInputFiles({
    name: "pending.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ),
  });
  await expect(composer).toHaveText("Stored second draft");
  await expect(p.locator('.compose button[title="Remove image"]')).toHaveCount(
    1,
  );

  // Click Archive on the launching draft row: it must not delete the draft or its stored payload.
  const launchingRow = p.locator(".session", {
    has: p.locator("[data-draft-indicator]"),
  });
  await expect(launchingRow).toBeVisible();
  await launchingRow.hover();
  await launchingRow.locator("button.archive").click();
  await expect(p.locator(".toast")).toContainText(
    "Session is still starting — wait a moment before archiving.",
  );
  await expect(p.locator(".toast")).not.toContainText("Archived");
  await expect(launchingRow).toHaveCount(1);
  expect(calls.filter((c) => c.type === "archive_session")).toHaveLength(0);
  await expect(composer).toHaveText("Stored second draft");
  await expect(p.locator('.compose button[title="Remove image"]')).toHaveCount(
    1,
  );
  const draftStorage = await p.evaluate(() =>
    Object.keys(localStorage).filter((k) => k.startsWith("pt:draft:new:")),
  );
  expect(draftStorage.length).toBeGreaterThan(0);

  // Promotion must carry the newer draft text and image onto the real session.
  releaseCreate?.();
  await expect
    .poll(() =>
      calls.some(
        (c) => c.type === "send_prompt" && c.session_key === "local:slow-1",
      ),
    )
    .toBe(true);
  await expect(composer).toHaveText("Stored second draft");
  await expect(p.locator('.compose button[title="Remove image"]')).toHaveCount(
    1,
  );
  await expect(p.locator(".session", { hasText: "Slow 1" })).toBeVisible();
  await expect(p.locator(".toast")).not.toContainText("Archived");
  const promoted = await p.evaluate(() =>
    JSON.parse(localStorage.getItem("pt:draft:local:slow-1") || "null"),
  );
  expect(promoted.parts.join("")).toContain("Stored second draft");
  expect(promoted.images).toHaveLength(1);
});

test("REQ-030: pending archive id is not resurrected by in-flight sessions_updated", async ({
  page: p,
}) => {
  const archiveCalls: string[] = [];
  let staleEvents = 0;
  let emit = (_event: unknown) => {};
  const initialSessions = [
    {
      ...session,
      session_key: "local:stopped",
      session_id: "stopped",
      title: "Stopped Shell",
      lifecycle: "stopped",
    },
    {
      ...session,
      session_key: "local:other",
      session_id: "other",
      title: "Other Work",
      lifecycle: "live",
    },
  ];
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap")
        data = {
          sessions: initialSessions,
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        };
      if (req.type === "subscribe_session")
        data = { ...view, session_key: req.session_key };
      if (req.type === "archive_session") {
        archiveCalls.push(req.session_key);
        // Stale fleet update with the old session list lands mid-RPC.
        setTimeout(() => {
          staleEvents += 1;
          emit({
            type: "sessions_updated",
            sessions: initialSessions,
            archived_recent: [],
          });
        }, 300);
        setTimeout(() => {
          const target = initialSessions.find(
            (s) => s.session_key === req.session_key,
          );
          const archivedEntry = {
            undo_token: "u-" + req.session_key,
            session_key: req.session_key,
            host_id: "local",
            session_id: target?.session_id ?? req.session_key,
            project_path: "/work/atlas",
            project_name: "atlas",
            title: target?.title ?? "",
            archived_at_ms: Date.now(),
            stop_outcome: "stopping",
          };
          ws.send(
            JSON.stringify({
              id,
              res: {
                ok: true,
                data: {
                  accepted: true,
                  archived: archivedEntry,
                  sessions: initialSessions.filter(
                    (s) => s.session_key !== req.session_key,
                  ),
                  archived_recent: [archivedEntry],
                },
              },
            }),
          );
        }, 1500);
        return;
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  await p
    .locator(".session button.fill", { hasText: "Stopped Shell" })
    .click();
  await expect(p.locator(".session.chosen")).toContainText("Stopped Shell");
  await p.keyboard.press("Alt+KeyA");
  await expect(p.locator(".session", { hasText: "Stopped Shell" })).toHaveCount(
    0,
  );
  await expect.poll(() => archiveCalls.length).toBe(1);
  await expect.poll(() => staleEvents).toBe(1);

  // The stale sessions_updated arrived while the archive RPC is still pending:
  // the archived row must not reappear.
  await expect(p.locator(".session")).toHaveCount(1);
  await expect(p.locator(".session")).toContainText("Other Work");
  await expect(p.locator(".session")).not.toContainText("Stopped Shell");

  // `stopping` is an immediate acceptance, not final archive success.
  await expect(p.locator(".toast")).toContainText(
    "Stopping and archiving “Stopped Shell”...",
    { timeout: 4000 },
  );
  await expect(p.locator(".toast")).not.toContainText("Could not archive");
  await expect(p.locator(".toast")).not.toContainText("Archived “");
  await expect(p.locator(".toast").getByRole("button", { name: "Undo" })).toBeVisible();
  await expect(p.locator(".session")).toHaveCount(1);
  await expect(p.locator(".session")).toContainText("Other Work");
});

async function recordToasts(p: Page) {
  await p.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __toasts?: string[] }).__toasts = seen;
    let last = "";
    const capture = () => {
      const text = document.querySelector(".toast")?.textContent?.trim() ?? "";
      if (text && text !== last) {
        last = text;
        seen.push(text);
      }
    };
    new MutationObserver(capture).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    capture();
  });
}

async function recordedToasts(p: Page): Promise<string[]> {
  return p.evaluate(
    () => (window as unknown as { __toasts?: string[] }).__toasts ?? [],
  );
}

test("REQ-031: archive failure update before stopping reply keeps restored row and drops stale archive entry", async ({
  page: p,
}) => {
  const detail = "daemon still responds to /health after terminate";
  const target = {
    ...session,
    session_key: "local:flaky",
    session_id: "flaky",
    title: "Flaky Shell",
    lifecycle: "stopped",
  };
  const other = {
    ...session,
    session_key: "local:other",
    session_id: "other",
    title: "Other Work",
    lifecycle: "live",
  };
  const failedTarget = {
    ...target,
    lifecycle: "live",
    activity: { discreet_error: detail },
    archive_risk: {
      requires_double_confirm: true,
      at_risk_items: ["shutdown unconfirmed (" + detail + ")"],
    },
  };
  let emit = (_event: unknown) => {};
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [target, other],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({ ...view, session_key: req.session_key });
        return;
      }
      if (req.type === "archive_session") {
        setTimeout(() => {
          emit({
            type: "sessions_updated",
            sessions: [failedTarget, other],
            archived_recent: [],
          });
        }, 900);
        setTimeout(() => {
          const archivedEntry = {
            undo_token: "u-flaky",
            session_key: target.session_key,
            host_id: "local",
            session_id: target.session_id,
            project_path: "/work/atlas",
            project_name: "atlas",
            title: target.title,
            archived_at_ms: Date.now(),
            stop_outcome: "stopping",
          };
          reply({
            accepted: true,
            archived: archivedEntry,
            sessions: [other],
            archived_recent: [archivedEntry],
          });
        }, 1500);
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  await p
    .locator(".session button.fill", { hasText: "Flaky Shell" })
    .click();
  await expect(p.locator(".session.chosen")).toContainText("Flaky Shell");
  await p.keyboard.press("Alt+KeyA");
  await expect(p.locator(".session", { hasText: "Flaky Shell" })).toHaveCount(0);

  // The failure update restores the row while the archive RPC is still pending.
  await expect(p.locator(".session", { hasText: "Flaky Shell" })).toHaveCount(1, {
    timeout: 1400,
  });
  await expect(
    p.locator(".session", { hasText: "Flaky Shell" }).locator(".error"),
  ).toBeVisible();
  // The late stopping reply must not overwrite the failure with success.
  await expect(p.locator(".toast")).toContainText(
    "Could not archive “Flaky Shell”.",
    { timeout: 4000 },
  );
  await expect(p.locator(".toast")).toContainText(detail);
  await expect(p.locator(".toast")).not.toContainText("Stopping and archiving");
  await expect(p.locator(".session", { hasText: "Flaky Shell" })).toHaveCount(1);
  await expect(p.locator(".toast").getByRole("button", { name: "Undo" })).toHaveCount(
    0,
  );
  await p.locator("[data-sidebar-filter-trigger]").click();
  await p.locator("[data-filter-archived]").click();
  await expect(p.getByRole("dialog")).toBeVisible();
  await expect(p.getByRole("dialog")).not.toContainText("Recently archived");
  await expect(p.getByRole("dialog")).not.toContainText("Flaky Shell");
});

test("REQ-031: archive failure update after stopping reply clears success toast and shows failure", async ({
  page: p,
}) => {
  const detail = "daemon still responds to /health after terminate";
  const target = {
    ...session,
    session_key: "local:flaky",
    session_id: "flaky",
    title: "Flaky Shell",
    lifecycle: "stopped",
  };
  const other = {
    ...session,
    session_key: "local:other",
    session_id: "other",
    title: "Other Work",
    lifecycle: "live",
  };
  const failedTarget = {
    ...target,
    lifecycle: "live",
    activity: { discreet_error: detail },
    archive_risk: {
      requires_double_confirm: true,
      at_risk_items: ["shutdown unconfirmed (" + detail + ")"],
    },
  };
  let emit = (_event: unknown) => {};
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [target, other],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({ ...view, session_key: req.session_key });
        return;
      }
      if (req.type === "archive_session") {
        setTimeout(() => {
          const archivedEntry = {
            undo_token: "u-flaky",
            session_key: target.session_key,
            host_id: "local",
            session_id: target.session_id,
            project_path: "/work/atlas",
            project_name: "atlas",
            title: target.title,
            archived_at_ms: Date.now(),
            stop_outcome: "stopping",
          };
          reply({
            accepted: true,
            archived: archivedEntry,
            sessions: [other],
            archived_recent: [archivedEntry],
          });
        }, 1500);
        setTimeout(() => {
          emit({
            type: "sessions_updated",
            sessions: [failedTarget, other],
            archived_recent: [],
          });
        }, 1800);
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  await recordToasts(p);
  await p
    .locator(".session button.fill", { hasText: "Flaky Shell" })
    .click();
  await expect(p.locator(".session.chosen")).toContainText("Flaky Shell");
  await p.keyboard.press("Alt+KeyA");
  await expect(p.locator(".session", { hasText: "Flaky Shell" })).toHaveCount(0);
  await expect(p.locator(".toast")).toContainText(
    "Could not stop “Flaky Shell”. " + detail,
    { timeout: 4000 },
  );
  await expect(p.locator(".toast").getByRole("button", { name: "Undo" })).toHaveCount(
    0,
  );
  await expect(p.locator(".session", { hasText: "Flaky Shell" })).toHaveCount(1);
  await expect(
    p.locator(".session", { hasText: "Flaky Shell" }).locator(".error"),
  ).toBeVisible();
  const toasts = await recordedToasts(p);
  const stoppingIndex = toasts.findIndex((t) =>
    t.includes("Stopping and archiving “Flaky Shell”..."),
  );
  const failureIndex = toasts.findIndex((t) =>
    t.includes("Could not stop “Flaky Shell”."),
  );
  expect(stoppingIndex).toBeGreaterThanOrEqual(0);
  expect(toasts.some((t) => t.includes("Stopping and archiving") && t.includes("Undo"))).toBe(
    true,
  );
  expect(failureIndex).toBeGreaterThan(stoppingIndex);
  expect(toasts.some((t) => t.includes("Archived “Flaky Shell”"))).toBe(false);
});

test("REQ-031: mixed batch archive surfaces the failed session instead of a blanket success", async ({
  page: p,
}) => {
  const detail = "daemon still responds to /health after terminate";
  const good = {
    ...session,
    session_key: "local:good",
    session_id: "good",
    title: "Good Shell",
    lifecycle: "stopped",
  };
  const bad = {
    ...session,
    session_key: "local:bad",
    session_id: "bad",
    title: "Bad Shell",
    lifecycle: "stopped",
  };
  const other = {
    ...session,
    session_key: "local:other",
    session_id: "other",
    title: "Other Work",
    lifecycle: "live",
  };
  const failedBad = {
    ...bad,
    lifecycle: "live",
    activity: { discreet_error: detail },
    archive_risk: {
      requires_double_confirm: true,
      at_risk_items: ["shutdown unconfirmed (" + detail + ")"],
    },
  };
  const goodEntry = {
    undo_token: "u-good",
    session_key: good.session_key,
    host_id: "local",
    session_id: good.session_id,
    project_path: "/work/atlas",
    project_name: "atlas",
    title: good.title,
    archived_at_ms: Date.now(),
    stop_outcome: "stopped",
  };
  const badEntry = {
    undo_token: "u-bad",
    session_key: bad.session_key,
    host_id: "local",
    session_id: bad.session_id,
    project_path: "/work/atlas",
    project_name: "atlas",
    title: bad.title,
    archived_at_ms: Date.now(),
    stop_outcome: "stopping",
  };
  let emit = (_event: unknown) => {};
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [good, bad, other],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({ ...view, session_key: req.session_key });
        return;
      }
      if (req.type === "archive_session") {
        if (req.session_key === good.session_key) {
          reply({
            accepted: true,
            archived: goodEntry,
            sessions: [bad, other],
            archived_recent: [goodEntry],
          });
          return;
        }
        setTimeout(() => {
          reply({
            accepted: true,
            archived: badEntry,
            sessions: [other],
            archived_recent: [badEntry, goodEntry],
          });
        }, 600);
        setTimeout(() => {
          emit({
            type: "sessions_updated",
            sessions: [failedBad, other],
            archived_recent: [goodEntry],
          });
        }, 900);
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  await recordToasts(p);
  await p.locator(".session button.fill", { hasText: "Good Shell" }).click();
  await p
    .locator(".session button.fill", { hasText: "Bad Shell" })
    .click({ modifiers: ["Shift"] });
  await expect(p.locator(".session.selected")).toHaveCount(2);
  await p.locator(".session", { hasText: "Bad Shell" }).click({ button: "right" });
  await p.getByRole("menuitem", { name: "Archive 2 sessions" }).click();
  await expect(p.locator(".toast")).toContainText(
    "Could not stop “Bad Shell”. " + detail,
    { timeout: 4000 },
  );
  await expect(p.locator(".toast")).not.toContainText("Archived 2 sessions");
  await expect(p.locator(".session", { hasText: "Good Shell" })).toHaveCount(0);
  await expect(p.locator(".session", { hasText: "Bad Shell" })).toHaveCount(1);
  await expect(
    p.locator(".session", { hasText: "Bad Shell" }).locator(".error"),
  ).toBeVisible();
  const toasts = await recordedToasts(p);
  expect(toasts.some((t) => t.includes("Archived 2 sessions"))).toBe(false);
  expect(toasts.some((t) => t.includes("Stopping and archiving 2 sessions"))).toBe(
    true,
  );
  await p.locator("[data-sidebar-filter-trigger]").click();
  await p.locator("[data-filter-archived]").click();
  await expect(p.getByRole("dialog")).toBeVisible();
  await expect(p.getByRole("dialog")).toContainText("Recently archived");
  await expect(p.getByRole("dialog")).toContainText("Good Shell");
  await expect(p.getByRole("dialog")).not.toContainText("Bad Shell");
});

test("REQ-032: unrelated discreet_error replayed during archive does not fail the archive", async ({
  page: p,
}) => {
  const pollError = "poll timed out";
  const target = {
    ...session,
    session_key: "local:poll",
    session_id: "poll",
    title: "Poll Shell",
    lifecycle: "stopped",
    activity: { discreet_error: pollError },
  };
  const other = {
    ...session,
    session_key: "local:other",
    session_id: "other",
    title: "Other Work",
    lifecycle: "live",
  };
  let staleReplayed = false;
  let emit = (_event: unknown) => {};
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [target, other],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({ ...view, session_key: req.session_key });
        return;
      }
      if (req.type === "archive_session") {
        setTimeout(() => {
          staleReplayed = true;
          // Stale replay of the pre-archive row while the RPC is still pending.
          emit({
            type: "sessions_updated",
            sessions: [target, other],
            archived_recent: [],
          });
        }, 900);
        setTimeout(() => {
          const stoppedEntry = {
            undo_token: "u-poll",
            session_key: target.session_key,
            host_id: "local",
            session_id: target.session_id,
            project_path: "/work/atlas",
            project_name: "atlas",
            title: target.title,
            archived_at_ms: Date.now(),
            stop_outcome: "stopped",
          };
          emit({
            type: "sessions_updated",
            sessions: [other],
            archived_recent: [stoppedEntry],
          });
          reply({
            accepted: true,
            archived: stoppedEntry,
            sessions: [other],
            archived_recent: [stoppedEntry],
          });
        }, 1500);
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  await recordToasts(p);
  await p.locator(".session button.fill", { hasText: "Poll Shell" }).click();
  await expect(p.locator(".session.chosen")).toContainText("Poll Shell");
  await p.keyboard.press("Alt+KeyA");
  await expect(p.locator(".session", { hasText: "Poll Shell" })).toHaveCount(0);
  await expect.poll(() => staleReplayed).toBe(true);
  await p.waitForTimeout(200);
  await expect(p.locator(".session", { hasText: "Poll Shell" })).toHaveCount(0);
  await expect(p.locator(".toast")).toContainText("Archived “Poll Shell”", {
    timeout: 4000,
  });
  await expect(p.locator(".session", { hasText: "Poll Shell" })).toHaveCount(0);
  const toasts = await recordedToasts(p);
  expect(toasts.some((t) => t.includes("Could not"))).toBe(false);
});

test("REQ-032: early stopped event before delayed stopping reply keeps final Archived toast", async ({
  page: p,
}) => {
  const target = {
    ...session,
    session_key: "local:early",
    session_id: "early",
    title: "Early Shell",
    lifecycle: "stopped",
  };
  const other = {
    ...session,
    session_key: "local:other",
    session_id: "other",
    title: "Other Work",
    lifecycle: "live",
  };
  const stoppingEntry = {
    undo_token: "u-early",
    session_key: target.session_key,
    host_id: "local",
    session_id: target.session_id,
    project_path: "/work/atlas",
    project_name: "atlas",
    title: target.title,
    archived_at_ms: Date.now(),
    stop_outcome: "stopping",
  };
  const stoppedEntry = { ...stoppingEntry, stop_outcome: "stopped" };
  let emit = (_event: unknown) => {};
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [target, other],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({ ...view, session_key: req.session_key });
        return;
      }
      if (req.type === "archive_session") {
        setTimeout(() => {
          emit({
            type: "sessions_updated",
            sessions: [other],
            archived_recent: [stoppedEntry],
          });
        }, 900);
        setTimeout(() => {
          reply({
            accepted: true,
            archived: stoppingEntry,
            sessions: [other],
            archived_recent: [stoppingEntry],
          });
        }, 1500);
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  await recordToasts(p);
  await p.locator(".session button.fill", { hasText: "Early Shell" }).click();
  await expect(p.locator(".session.chosen")).toContainText("Early Shell");
  await p.keyboard.press("Alt+KeyA");
  await expect(p.locator(".session", { hasText: "Early Shell" })).toHaveCount(0);
  await expect(p.locator(".toast")).toContainText("Archived “Early Shell”", {
    timeout: 4000,
  });
  await expect(p.locator(".toast").getByRole("button", { name: "Undo" })).toBeVisible();
  // A later authoritative snapshot must not reveal a retained stale operation.
  emit({
    type: "sessions_updated",
    sessions: [other],
    archived_recent: [stoppedEntry],
  });
  await p.waitForTimeout(200);
  await expect(p.locator(".toast")).toContainText("Archived “Early Shell”");
  await expect(p.locator(".session", { hasText: "Early Shell" })).toHaveCount(0);
  const toasts = await recordedToasts(p);
  expect(toasts.some((t) => t.includes("Stopping and archiving"))).toBe(false);
});

test("REQ-032: authoritative re-admission clears stale stopping toast and shows restored row", async ({
  page: p,
}) => {
  const target = {
    ...session,
    session_key: "local:restored",
    session_id: "restored",
    title: "Restored Shell",
    lifecycle: "stopped",
  };
  const healthy = { ...target, lifecycle: "live" };
  const other = {
    ...session,
    session_key: "local:other",
    session_id: "other",
    title: "Other Work",
    lifecycle: "live",
  };
  let snapshots = 0;
  let emit = (_event: unknown) => {};
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [target, other],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({ ...view, session_key: req.session_key });
        return;
      }
      if (req.type === "archive_session") {
        const stoppingEntry = {
          undo_token: "u-stop",
          session_key: target.session_key,
          host_id: "local",
          session_id: target.session_id,
          project_path: "/work/atlas",
          project_name: "atlas",
          title: target.title,
          archived_at_ms: Date.now(),
          stop_outcome: "stopping",
        };
        setTimeout(() => {
          reply({
            accepted: true,
            archived: stoppingEntry,
            sessions: [other],
            archived_recent: [stoppingEntry],
          });
        }, 500);
        setTimeout(() => {
          snapshots += 1;
          emit({
            type: "sessions_updated",
            sessions: [healthy, other],
            archived_recent: [],
          });
        }, 900);
        setTimeout(() => {
          snapshots += 1;
          emit({
            type: "sessions_updated",
            sessions: [healthy, other],
            archived_recent: [],
          });
        }, 1200);
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  await p
    .locator(".session button.fill", { hasText: "Restored Shell" })
    .click();
  await expect(p.locator(".session.chosen")).toContainText("Restored Shell");
  await p.keyboard.press("Alt+KeyA");
  await expect(p.locator(".session", { hasText: "Restored Shell" })).toHaveCount(0);
  await expect(p.locator(".toast")).toContainText(
    "Stopping and archiving “Restored Shell”...",
    { timeout: 1400 },
  );
  // Another client restores the session while it was stopping: the healthy row
  // returns immediately and the stale Undo toast is cleared.
  await expect(p.locator(".session", { hasText: "Restored Shell" })).toHaveCount(1, {
    timeout: 1400,
  });
  await expect(p.locator(".toast")).toHaveCount(0, { timeout: 1400 });
  await expect(p.locator(".session", { hasText: "Restored Shell" }).locator(".error")).toHaveCount(0);
  await expect.poll(() => snapshots).toBe(2);
  await expect(p.locator(".session", { hasText: "Restored Shell" })).toHaveCount(1);
  await expect(p.locator(".toast")).toHaveCount(0);
});


test("REQ-033: retry with identical shutdown-unconfirmed failure surfaces failure after stopping token disappears", async ({
  page: p,
}) => {
  const detail = "missing credentials";
  const failedRow = {
    ...session,
    session_key: "local:early",
    session_id: "early",
    title: "Early Shell",
    lifecycle: "live",
    activity: { discreet_error: detail },
    archive_risk: {
      requires_double_confirm: true,
      at_risk_items: ["shutdown unconfirmed (" + detail + ")"],
    },
  };
  const other = {
    ...session,
    session_key: "local:other",
    session_id: "other",
    title: "Other Work",
    lifecycle: "live",
  };
  let emit = (_event: unknown) => {};
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [failedRow, other],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({ ...view, session_key: req.session_key });
        return;
      }
      if (req.type === "archive_session") {
        const stoppingEntry = {
          undo_token: "u-retry",
          session_key: failedRow.session_key,
          host_id: "local",
          session_id: failedRow.session_id,
          project_path: "/work/atlas",
          project_name: "atlas",
          title: failedRow.title,
          archived_at_ms: Date.now(),
          stop_outcome: "stopping",
        };
        setTimeout(() => {
          emit({
            type: "sessions_updated",
            sessions: [other],
            archived_recent: [stoppingEntry],
          });
        }, 400);
        setTimeout(() => {
          emit({
            type: "sessions_updated",
            sessions: [failedRow, other],
            archived_recent: [],
          });
        }, 900);
        setTimeout(() => {
          reply({
            accepted: true,
            archived: stoppingEntry,
            sessions: [other],
            archived_recent: [stoppingEntry],
          });
        }, 1500);
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  await p.locator(".session button.fill", { hasText: "Early Shell" }).click();
  await expect(p.locator(".session.chosen")).toContainText("Early Shell");
  // Live session with risk requires two presses (400ms cooldown).
  await p.keyboard.press("Alt+KeyA");
  await p.waitForTimeout(450);
  await p.keyboard.press("Alt+KeyA");

  // Wait past the 1500ms stopping reply: identical failure row must remain visible,
  // error toast shown, and NO Stopping/Undo toast.
  await expect(p.locator(".toast")).toContainText(detail, { timeout: 3000 });
  await expect(p.locator(".toast")).not.toContainText("Stopping and archiving");
  await expect(p.locator(".toast").getByRole("button", { name: "Undo" })).toHaveCount(0);
  await expect(p.locator(".session", { hasText: "Early Shell" })).toHaveCount(1);
});

test("REQ-033: healthy restore superseding early stopped before delayed reply keeps row visible without Archived+Undo", async ({
  page: p,
}) => {
  const target = {
    ...session,
    session_key: "local:early",
    session_id: "early",
    title: "Early Shell",
    lifecycle: "live",
  };
  const other = {
    ...session,
    session_key: "local:other",
    session_id: "other",
    title: "Other Work",
    lifecycle: "live",
  };
  let emit = (_event: unknown) => {};
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [target, other],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({ ...view, session_key: req.session_key });
        return;
      }
      if (req.type === "archive_session") {
        const stoppedEntry = {
          undo_token: "u-superseded",
          session_key: target.session_key,
          host_id: "local",
          session_id: target.session_id,
          project_path: "/work/atlas",
          project_name: "atlas",
          title: target.title,
          archived_at_ms: Date.now(),
          stop_outcome: "stopped",
        };
        const stoppingEntry = { ...stoppedEntry, stop_outcome: "stopping" };
        setTimeout(() => {
          emit({
            type: "sessions_updated",
            sessions: [other],
            archived_recent: [stoppedEntry],
          });
        }, 700);
        setTimeout(() => {
          emit({
            type: "sessions_updated",
            sessions: [target, other],
            archived_recent: [],
          });
        }, 1000);
        setTimeout(() => {
          reply({
            accepted: true,
            archived: stoppingEntry,
            sessions: [other],
            archived_recent: [stoppingEntry],
          });
        }, 1400);
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  await p.locator(".session button.fill", { hasText: "Early Shell" }).click();
  await p.keyboard.press("Alt+KeyA");
  await p.waitForTimeout(450);
  await p.keyboard.press("Alt+KeyA");

  await p.waitForTimeout(1700);
  await expect(p.locator(".session", { hasText: "Early Shell" })).toHaveCount(1);
  await expect(p.locator(".toast")).toHaveCount(0);
});

test("REQ-033: stopped token A does not complete newer stopping token B", async ({
  page: p,
}) => {
  const target = {
    ...session,
    session_key: "local:early",
    session_id: "early",
    title: "Early Shell",
    lifecycle: "live",
  };
  const other = {
    ...session,
    session_key: "local:other",
    session_id: "other",
    title: "Other Work",
    lifecycle: "live",
  };
  let emit = (_event: unknown) => {};
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [target, other],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({ ...view, session_key: req.session_key });
        return;
      }
      if (req.type === "archive_session") {
        const tokenA = {
          undo_token: "u-token-A",
          session_key: target.session_key,
          host_id: "local",
          session_id: target.session_id,
          project_path: "/work/atlas",
          project_name: "atlas",
          title: target.title,
          archived_at_ms: Date.now() - 100,
          stop_outcome: "stopped",
        };
        const tokenB = {
          ...tokenA,
          undo_token: "u-token-B",
          archived_at_ms: Date.now(),
          stop_outcome: "stopping",
        };
        setTimeout(() => {
          emit({
            type: "sessions_updated",
            sessions: [other],
            archived_recent: [tokenA],
          });
        }, 600);
        setTimeout(() => {
          emit({
            type: "sessions_updated",
            sessions: [other],
            archived_recent: [tokenB],
          });
        }, 900);
        setTimeout(() => {
          reply({
            accepted: true,
            archived: tokenB,
            sessions: [other],
            archived_recent: [tokenB],
          });
        }, 1300);
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  await p.locator(".session button.fill", { hasText: "Early Shell" }).click();
  await p.keyboard.press("Alt+KeyA");
  await p.waitForTimeout(450);
  await p.keyboard.press("Alt+KeyA");

  // Token A must NOT prematurely complete token B: UI must show Stopping and archiving.
  await expect(p.locator(".toast")).toContainText(
    "Stopping and archiving “Early Shell”...",
    { timeout: 3000 },
  );
  await expect(p.locator(".session", { hasText: "Early Shell" })).toHaveCount(0);
});


test("REQ-034: mixed batch archive counts restored session separately and does not claim Archived 2 sessions", async ({
  page: p,
}) => {
  const good = {
    ...session,
    session_key: "local:good",
    session_id: "good",
    title: "Good Shell",
    lifecycle: "stopped",
  };
  const bad = {
    ...session,
    session_key: "local:bad",
    session_id: "bad",
    title: "Bad Shell",
    lifecycle: "stopped",
  };
  const other = {
    ...session,
    session_key: "local:other",
    session_id: "other",
    title: "Other Work",
    lifecycle: "live",
  };
  let emit = (_event: unknown) => {};
  const goodArchived = {
    undo_token: "u-good",
    session_key: good.session_key,
    host_id: "local",
    session_id: good.session_id,
    project_path: "/work/atlas",
    project_name: "atlas",
    title: good.title,
    archived_at_ms: Date.now(),
    stop_outcome: "stopped",
  };
  const badStopping = {
    undo_token: "u-bad-restored",
    session_key: bad.session_key,
    host_id: "local",
    session_id: bad.session_id,
    project_path: "/work/atlas",
    project_name: "atlas",
    title: bad.title,
    archived_at_ms: Date.now(),
    stop_outcome: "stopping",
  };
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [good, bad, other],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({ ...view, session_key: req.session_key });
        return;
      }
      if (req.type === "archive_session") {
        if (req.session_key === good.session_key) {
          reply({
            accepted: true,
            archived: goodArchived,
            sessions: [bad, other],
            archived_recent: [goodArchived],
          });
          return;
        }
        if (req.session_key === bad.session_key) {
          setTimeout(() => {
            emit({
              type: "sessions_updated",
              sessions: [other],
              archived_recent: [badStopping, goodArchived],
            });
          }, 400);
          setTimeout(() => {
            emit({
              type: "sessions_updated",
              sessions: [{ ...bad, lifecycle: "live" }, other],
              archived_recent: [goodArchived],
            });
          }, 900);
          setTimeout(() => {
            reply({
              accepted: true,
              archived: badStopping,
              sessions: [other],
              archived_recent: [badStopping, goodArchived],
            });
          }, 1200);
          return;
        }
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  await p.locator(".session button.fill", { hasText: "Good Shell" }).click();
  await p
    .locator(".session button.fill", { hasText: "Bad Shell" })
    .click({ modifiers: ["Shift"] });
  await expect(p.locator(".session.selected")).toHaveCount(2);
  await p.locator(".session", { hasText: "Bad Shell" }).click({ button: "right" });
  await p.getByRole("menuitem", { name: "Archive 2 sessions" }).click();

  // Good Shell archived; Bad Shell restored healthy -> must NOT say "Archived 2 sessions".
  await expect(p.locator(".toast")).toContainText("Archived “Good Shell”", {
    timeout: 3000,
  });
  await expect(p.locator(".toast")).toContainText("1 restored");
  await expect(p.locator(".toast")).not.toContainText("Archived 2 sessions");
  await expect(p.locator(".session", { hasText: "Good Shell" })).toHaveCount(0);
  await expect(p.locator(".session", { hasText: "Bad Shell" })).toHaveCount(1);
});

test("A2 point: executeCommand refer inserts reference and shortcut recorder blocks annotate pointing capture", async ({
  page: p,
}) => {
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [session],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply(view);
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  const composer = p.locator("[data-composer]");
  await expect(composer).toBeVisible();
  await expect(p.locator(".markdown p").first()).toBeVisible();

  // 1. executeCommand("refer", ...) works programmatically on selected transcript text.
  const referResult = await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    const target = document.querySelector<HTMLElement>(".markdown p");
    if (!target) {
      return { hasTarget: false, canExecute: false, executed: false };
    }
    const range = document.createRange();
    range.selectNodeContents(target);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);

    const ctx = { hasSession: true, inEditable: false, modalOpen: false };
    const canExecute = keys.canExecuteCommand("refer", ctx);
    const executed = keys.executeCommand("refer", ctx);
    return { hasTarget: true, canExecute, executed };
  });
  expect(referResult).toEqual({
    hasTarget: true,
    canExecute: true,
    executed: true,
  });
  await expect(composer.locator(".chip")).toHaveCount(1);

  // 2. Pressing annotate chord (Meta+Shift+KeyA) while recording another shortcut
  //    displays the duplicate-binding conflict and does NOT enter pointing mode.
  await p.keyboard.press("Meta+Slash");
  await expect(p.getByRole("dialog")).toContainText("Shortcuts");
  await p.locator('[data-command-id="search"]').click();
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText(
    "Press shortcut…",
  );
  await p.keyboard.press("Meta+Shift+KeyA");
  await expect(p.locator("[data-shortcut-error]")).toContainText(
    "Toggle pointing mode",
  );
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText(
    "Press shortcut…",
  );
  await expect(p.locator("body")).not.toHaveClass(/pointing/);

  // 3. Pressing reserved dedicated pointing chord (Meta+Alt+Shift+KeyP) while recording
  //    also displays the conflict error and does NOT rebind Search or enter pointing mode.
  await p.keyboard.press("Meta+Alt+Shift+KeyP");
  await expect(p.locator("[data-shortcut-error]")).toContainText("reserved");
  await expect(p.locator("[data-shortcut-error]")).toContainText(
    "Toggle pointing mode",
  );
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText(
    "Press shortcut…",
  );
  await expect(p.locator("body")).not.toHaveClass(/pointing/);

  // 4. Pressing reserved dedicated pointing chord (Ctrl+Alt+Shift+KeyP) while recording
  //    also displays the reservation error, keeps the recorder active, leaves Search
  //    unchanged, and does NOT enter pointing mode.
  await p.keyboard.press("Control+Alt+Shift+KeyP");
  await expect(p.locator("[data-shortcut-error]")).toContainText("⌃⌥⇧P");
  await expect(p.locator("[data-shortcut-error]")).toContainText("reserved");
  await expect(p.locator("[data-shortcut-error]")).toContainText(
    "Toggle pointing mode",
  );
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText(
    "Press shortcut…",
  );
  await expect(p.locator("body")).not.toHaveClass(/pointing/);

  // Closing the Shortcuts modal leaves the Search binding intact and restores normal
  // pointing capture for both annotate and reserved chords.
  await p.keyboard.press("Escape");
  await p.keyboard.press("Meta+KeyK");
  await expect(p.getByRole("dialog")).toContainText("Search sessions");
  await p.keyboard.press("Escape");
  await p.keyboard.press("Meta+Shift+KeyA");
  await expect(p.locator("body")).toHaveClass(/pointing/);
  await p.keyboard.press("Escape");
  await expect(p.locator("body")).not.toHaveClass(/pointing/);
  await p.keyboard.press("Meta+Alt+Shift+KeyP");
  await expect(p.locator("body")).toHaveClass(/pointing/);
  await p.keyboard.press("Escape");
  await expect(p.locator("body")).not.toHaveClass(/pointing/);
  await p.keyboard.press("Control+Alt+Shift+KeyP");
  await expect(p.locator("body")).toHaveClass(/pointing/);
  await p.keyboard.press("Escape");
  await expect(p.locator("body")).not.toHaveClass(/pointing/);
});

test("A2 point: capture-phase annotate and refer hotkeys route through registered command handlers", async ({
  page: p,
}) => {
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [session],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply(view);
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  const composer = p.locator("[data-composer]");
  await expect(composer).toBeVisible();
  await expect(p.locator(".markdown p").first()).toBeVisible();

  // Register replacement handlers for annotate and refer.
  await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    const state = {
      annotateCalls: 0,
      referCalls: 0,
      dispose: () => {},
    };
    state.dispose = keys.registerCommandHandlers({
      annotate: () => {
        state.annotateCalls += 1;
      },
      refer: () => {
        state.referCalls += 1;
      },
    });
    (window as unknown as { __pointOverride?: typeof state }).__pointOverride =
      state;

    // Select transcript text so default refer would insert a chip if bypassed.
    const target = document.querySelector<HTMLElement>(".markdown p");
    if (target) {
      const range = document.createRange();
      range.selectNodeContents(target);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
  });

  // Pressing annotate (Meta+Shift+KeyA), dedicated pointing chord, and refer (Alt+KeyR)
  // invokes replacement handlers once each without toggling pointing or inserting a chip.
  await p.keyboard.press("Meta+Shift+KeyA");
  await expect(p.locator("body")).not.toHaveClass(/pointing/);
  await p.keyboard.press("Meta+Alt+Shift+KeyP");
  await expect(p.locator("body")).not.toHaveClass(/pointing/);
  await p.keyboard.press("Alt+KeyR");
  await expect(composer.locator(".chip")).toHaveCount(0);

  // Meta+Digit1 must NOT trigger pointing mode or the annotate handler.
  await p.keyboard.press("Meta+Digit1");
  await expect(p.locator("body")).not.toHaveClass(/pointing/);

  // Repeated Meta+Alt+Shift+KeyP and simultaneous Meta+Ctrl+Alt+Shift+KeyP
  // also route through the annotate handler and call preventDefault().
  const dedicatedEdgeCases = await p.evaluate(() => {
    const repeatEvent = new KeyboardEvent("keydown", {
      key: "P",
      code: "KeyP",
      metaKey: true,
      altKey: true,
      shiftKey: true,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    const metaCtrlEvent = new KeyboardEvent("keydown", {
      key: "P",
      code: "KeyP",
      metaKey: true,
      ctrlKey: true,
      altKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(repeatEvent);
    document.body.dispatchEvent(metaCtrlEvent);
    return {
      repeatPrevented: repeatEvent.defaultPrevented,
      metaCtrlPrevented: metaCtrlEvent.defaultPrevented,
    };
  });
  expect(dedicatedEdgeCases).toEqual({
    repeatPrevented: true,
    metaCtrlPrevented: true,
  });
  await expect(p.locator("body")).not.toHaveClass(/pointing/);

  const counts = await p.evaluate(() => {
    const state = (
      window as unknown as {
        __pointOverride?: {
          annotateCalls: number;
          referCalls: number;
          dispose: () => void;
        };
      }
    ).__pointOverride;
    return {
      annotateCalls: state?.annotateCalls ?? -1,
      referCalls: state?.referCalls ?? -1,
    };
  });
  expect(counts).toEqual({ annotateCalls: 4, referCalls: 1 });

  // Disposing the replacement handlers restores default pointing and refer behavior.
  await p.evaluate(() => {
    (
      window as unknown as {
        __pointOverride?: { dispose: () => void };
      }
    ).__pointOverride?.dispose();
    const target = document.querySelector<HTMLElement>(".markdown p");
    if (target) {
      const range = document.createRange();
      range.selectNodeContents(target);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
  });

  await p.keyboard.press("Meta+Shift+KeyA");
  await expect(p.locator("body")).toHaveClass(/pointing/);
  await p.keyboard.press("Escape");
  await expect(p.locator("body")).not.toHaveClass(/pointing/);

  await p.keyboard.press("Alt+KeyR");
  await expect(composer.locator(".chip")).toHaveCount(1);
});

test("A2 point: rebound editing-key annotate and refer chords preserve composer editing", async ({
  page: p,
}) => {
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [session],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply(view);
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  const composer = p.locator("[data-composer]");
  await expect(composer).toBeVisible();
  await expect(p.locator(".markdown p").first()).toBeVisible();

  await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    keys.rebind("annotate", "Alt+Backspace");
    keys.rebind("refer", "Alt+Delete");

    const state = {
      annotateCalls: 0,
      referCalls: 0,
      editableDefaultPrevented: [] as Array<{
        code: string;
        prevented: boolean;
      }>,
      dispose: () => {},
    };
    state.dispose = keys.registerCommandHandlers({
      annotate: () => {
        state.annotateCalls += 1;
      },
      refer: () => {
        state.referCalls += 1;
      },
    });
    const el = document.querySelector<HTMLElement>("[data-composer]");
    el?.addEventListener("keydown", (e) => {
      if (e.altKey && (e.code === "Backspace" || e.code === "Delete")) {
        state.editableDefaultPrevented.push({
          code: e.code,
          prevented: e.defaultPrevented,
        });
      }
    });
    (
      window as unknown as { __pointEditableGuard?: typeof state }
    ).__pointEditableGuard = state;
  });

  // Focus the contenteditable composer, type three words, and place the caret
  // between "beta" and " gamma" so Alt+Backspace deletes "beta" and Alt+Delete deletes "gamma".
  await composer.click();
  await p.keyboard.type("alpha beta gamma");
  await expect(composer).toContainText("alpha beta gamma");
  await p.evaluate(() => {
    const el = document.querySelector<HTMLElement>("[data-composer]");
    const node = el?.firstChild;
    if (!el || !node || node.nodeType !== Node.TEXT_NODE) return;
    el.focus();
    const range = document.createRange();
    range.setStart(node, "alpha beta".length);
    range.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  });

  await p.keyboard.press("Alt+Backspace");
  const afterBackspace = await composer.innerText();
  expect(afterBackspace).toContain("alpha");
  expect(afterBackspace).not.toContain("beta");
  expect(afterBackspace).toContain("gamma");

  await p.keyboard.press("Alt+Delete");
  const afterDelete = await composer.innerText();
  expect(afterDelete.trim()).toBe("alpha");

  const inEditableState = await p.evaluate(() => {
    const state = (
      window as unknown as {
        __pointEditableGuard?: {
          annotateCalls: number;
          referCalls: number;
          editableDefaultPrevented: Array<{ code: string; prevented: boolean }>;
        };
      }
    ).__pointEditableGuard;
    return {
      annotateCalls: state?.annotateCalls ?? -1,
      referCalls: state?.referCalls ?? -1,
      editableDefaultPrevented: state?.editableDefaultPrevented ?? [],
    };
  });
  expect(inEditableState).toEqual({
    annotateCalls: 0,
    referCalls: 0,
    editableDefaultPrevented: [
      { code: "Backspace", prevented: false },
      { code: "Delete", prevented: false },
    ],
  });

  // Non-editing dedicated pointing chord still works while focused in the composer.
  await p.keyboard.press("Meta+Alt+Shift+KeyP");

  // Moving focus outside any editable target allows the rebound Alt+Backspace
  // and Alt+Delete shortcuts to invoke annotate and refer.
  await p.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
  });
  await p.keyboard.press("Alt+Backspace");
  await p.keyboard.press("Alt+Delete");

  const afterOutside = await p.evaluate(() => {
    const state = (
      window as unknown as {
        __pointEditableGuard?: {
          annotateCalls: number;
          referCalls: number;
          dispose: () => void;
        };
      }
    ).__pointEditableGuard;
    const out = {
      annotateCalls: state?.annotateCalls ?? -1,
      referCalls: state?.referCalls ?? -1,
    };
    state?.dispose();
    return out;
  });
  expect(afterOutside).toEqual({ annotateCalls: 2, referCalls: 1 });
});

test("A2 Back/Forward: empty-session Alt+ArrowLeft/Right preventDefault on ordinary and repeated presses", async ({
  page: p,
}) => {
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  await expect(p.locator(".shell")).toBeVisible();
  await expect(p.locator(".empty")).toBeVisible();
  await expect(p.locator(".session")).toHaveCount(0);

  const prevented = await p.evaluate(() => {
    const dispatch = (code: "ArrowLeft" | "ArrowRight", repeat: boolean) => {
      const ev = new KeyboardEvent("keydown", {
        key: code,
        code,
        altKey: true,
        repeat,
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    return {
      leftOrdinary: dispatch("ArrowLeft", false),
      rightOrdinary: dispatch("ArrowRight", false),
      leftRepeat: dispatch("ArrowLeft", true),
      rightRepeat: dispatch("ArrowRight", true),
    };
  });

  expect(prevented).toEqual({
    leftOrdinary: true,
    rightOrdinary: true,
    leftRepeat: true,
    rightRepeat: true,
  });
});

test("A2 Back/Forward & popup hotkeys: empty-session built-in shortcuts preventDefault without invoking handlers and respect editable guards", async ({
  page: p,
}) => {
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  await expect(p.locator(".shell")).toBeVisible();
  await expect(p.locator(".empty")).toBeVisible();
  await expect(p.locator(".session")).toHaveCount(0);

  const result = await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");

    const sessionDependent = keys.BUILTIN_COMMANDS.filter((cmd) =>
      Boolean("when" in cmd && cmd.when),
    );
    const invoked: string[] = [];
    const handlers: Record<string, () => void> = {};
    for (const cmd of sessionDependent) {
      handlers[cmd.id] = () => {
        invoked.push(cmd.id);
      };
    }

    const disposeHandlers = keys.registerCommandHandlers(handlers);
    const disposeDynamic = keys.registerCommand({
      id: "test.emptySession.unavailable",
      title: "Unavailable dynamic command",
      category: "General",
      defaultKeys: ["Alt+Shift+KeyJ"],
      when: () => false,
      handler: () => {
        invoked.push("test.emptySession.unavailable");
      },
    });

    const dispatchChord = (target: EventTarget, chord: string): boolean => {
      const parts = chord.split("+");
      const code = parts[parts.length - 1]!;
      const mods = new Set(parts.slice(0, -1));
      const ev = new KeyboardEvent("keydown", {
        key: code,
        code,
        metaKey: mods.has("Meta"),
        ctrlKey: mods.has("Ctrl"),
        altKey: mods.has("Alt"),
        shiftKey: mods.has("Shift"),
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(ev);
      return ev.defaultPrevented;
    };

    const tempEls: HTMLElement[] = [];
    try {
      const emptyCtx = {
        hasSession: false,
        inEditable: false,
        modalOpen: false,
      };
      const canExecuteResults = sessionDependent.map((cmd) =>
        keys.canExecuteCommand(cmd.id, emptyCtx),
      );
      const executeResults = sessionDependent.map((cmd) =>
        keys.executeCommand(cmd.id, emptyCtx),
      );

      const builtinPrevented: Record<string, boolean> = {};
      for (const cmd of sessionDependent) {
        const chord = cmd.defaultKeys[0];
        if (!chord) continue;
        builtinPrevented[cmd.id] = dispatchChord(document.body, chord);
      }

      const dynamicPrevented = dispatchChord(document.body, "Alt+Shift+KeyJ");

      const reboundToEditingKey = keys.rebind("nextWaiting", "Alt+Backspace");
      const reboundOutsidePrevented = dispatchChord(
        document.body,
        "Alt+Backspace",
      );

      const input = document.createElement("input");
      const textarea = document.createElement("textarea");
      const editable = document.createElement("div");
      editable.setAttribute("contenteditable", "true");
      tempEls.push(input, textarea, editable);
      for (const el of tempEls) document.body.appendChild(el);

      const editablePrevented: Record<string, Record<string, boolean>> = {};
      const editableTargets: Array<[string, HTMLElement]> = [
        ["input", input],
        ["textarea", textarea],
        ["contenteditable", editable],
      ];
      for (const [label, el] of editableTargets) {
        el.focus();
        editablePrevented[label] = {
          altBackspace: dispatchChord(el, "Alt+Backspace"),
          altDelete: dispatchChord(el, "Alt+Delete"),
          altArrowLeft: dispatchChord(el, "Alt+ArrowLeft"),
          altKeyA: dispatchChord(el, "Alt+KeyA"),
        };
      }

      return {
        sessionDependentCount: sessionDependent.length,
        allBuiltinPrevented: Object.values(builtinPrevented).every(Boolean),
        unpreventedBuiltins: Object.entries(builtinPrevented)
          .filter(([, prevented]) => !prevented)
          .map(([id]) => id),
        anyCanExecute: canExecuteResults.some(Boolean),
        anyExecuted: executeResults.some(Boolean),
        dynamicPrevented,
        reboundToEditingKey,
        reboundOutsidePrevented,
        editablePrevented,
        invoked,
      };
    } finally {
      for (const el of tempEls) el.remove();
      keys.resetKeys();
      disposeDynamic();
      disposeHandlers();
    }
  });

  expect(result).toEqual({
    sessionDependentCount: 26,
    allBuiltinPrevented: true,
    unpreventedBuiltins: [],
    anyCanExecute: false,
    anyExecuted: false,
    dynamicPrevented: false,
    reboundToEditingKey: true,
    reboundOutsidePrevented: true,
    editablePrevented: {
      input: {
        altBackspace: false,
        altDelete: false,
        altArrowLeft: false,
        altKeyA: false,
      },
      textarea: {
        altBackspace: false,
        altDelete: false,
        altArrowLeft: false,
        altKeyA: false,
      },
      contenteditable: {
        altBackspace: false,
        altDelete: false,
        altArrowLeft: false,
        altKeyA: false,
      },
    },
    invoked: [],
  });
});

test("A2 point: refer only consumes Alt+KeyR when a selection or handler handles it", async ({
  page: p,
}) => {
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          sessions: [session],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({
          ...view,
          transcript: [
            {
              ...turn,
              turn_id: "t-refer-1",
              final_answer_markdown:
                "Selectable reference paragraph for Option+R testing.",
            },
          ],
        });
        return;
      }
      reply();
    });
  });

  await p.goto("/?pt_token=test");
  const composer = p.locator("[data-composer]");
  await expect(composer).toBeVisible();
  await expect(p.locator(".markdown p").first()).toContainText(
    "Selectable reference paragraph",
  );

  // 1. Open Search (Cmd+K), focus search input with no selection -> Alt+KeyR must NOT preventDefault.
  await p.keyboard.press("Meta+KeyK");
  const searchDialog = p.getByRole("dialog", { name: "Command palette" });
  await expect(searchDialog).toBeVisible();
  const searchInput = searchDialog.locator("input").first();
  await searchInput.focus();
  await expect(searchInput).toBeFocused();

  const searchPrevented = await p.evaluate(() => {
    window.getSelection()?.removeAllRanges();
    const input = document.querySelector<HTMLInputElement>(".modal input");
    if (!input) throw new Error("missing search input");
    input.focus();
    const ev = new KeyboardEvent("keydown", {
      key: "r",
      code: "KeyR",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(searchPrevented).toBe(false);
  await expect(composer.locator(".chip")).toHaveCount(0);

  // Close Search.
  await p.keyboard.press("Escape");
  await expect(searchDialog).toHaveCount(0);

  // 2. With no modal and no selection (composer focused), Alt+KeyR also must NOT preventDefault.
  const noSelPrevented = await p.evaluate(() => {
    window.getSelection()?.removeAllRanges();
    const el = document.querySelector<HTMLElement>("[data-composer]");
    if (!el) throw new Error("missing composer");
    el.focus();
    const ev = new KeyboardEvent("keydown", {
      key: "r",
      code: "KeyR",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(noSelPrevented).toBe(false);
  await expect(composer.locator(".chip")).toHaveCount(0);

  // 3. With a transcript text selection, Alt+KeyR inserts the reference and sets defaultPrevented === true.
  const withSelPrevented = await p.evaluate(() => {
    const para = document.querySelector<HTMLElement>(".markdown p");
    const textNode = para?.firstChild;
    if (!para || !textNode || textNode.nodeType !== Node.TEXT_NODE) {
      throw new Error("missing transcript paragraph text");
    }
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, "Selectable reference".length);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);

    const ev = new KeyboardEvent("keydown", {
      key: "r",
      code: "KeyR",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    para.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(withSelPrevented).toBe(true);
  await expect(composer.locator(".chip")).toHaveCount(1);

  // 4. Replacement refer handlers: returning false declines without preventDefault or double-invocation;
  //    returning void/true consumes the event and sets defaultPrevented === true.
  const replacementResult = await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");

    let declinedCalls = 0;
    const disposeDecline = keys.registerCommandHandlers({
      refer: () => {
        declinedCalls += 1;
        return false;
      },
    });
    let declinedPrevented = false;
    try {
      const ev = new KeyboardEvent("keydown", {
        key: "r",
        code: "KeyR",
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(ev);
      declinedPrevented = ev.defaultPrevented;
    } finally {
      disposeDecline();
    }

    let handledCalls = 0;
    const disposeHandle = keys.registerCommandHandlers({
      refer: () => {
        handledCalls += 1;
      },
    });
    let handledPrevented = false;
    try {
      const ev = new KeyboardEvent("keydown", {
        key: "r",
        code: "KeyR",
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(ev);
      handledPrevented = ev.defaultPrevented;
    } finally {
      disposeHandle();
    }

    return {
      declinedCalls,
      declinedPrevented,
      handledCalls,
      handledPrevented,
    };
  });
  expect(replacementResult).toEqual({
    declinedCalls: 1,
    declinedPrevented: false,
    handledCalls: 1,
    handledPrevented: true,
  });
});

test("A2 point: active interview lets Alt+KeyR pass through in Your answer textarea", async ({
  page: p,
}) => {
  await host(p, true);
  await p.getByText("Blue").click();
  await p.getByText("Next", { exact: true }).click();
  const answer = p.getByLabel("Your answer");
  await expect(answer).toBeVisible();
  await expect(p.locator("[data-composer]")).toHaveCount(0);

  await answer.focus();
  await expect(answer).toBeFocused();
  const prevented = await answer.evaluate((el) => {
    const ev = new KeyboardEvent("keydown", {
      key: "r",
      code: "KeyR",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(prevented).toBe(false);
});

test("A2 point: composing dedicated pointing chords invoke annotate and preventDefault", async ({
  page: p,
}) => {
  await host(p);
  await expect(p.locator("[data-composer]")).toBeVisible();

  const results = await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");

    const chords = [
      { label: "Meta+Alt+Shift+KeyP", metaKey: true, ctrlKey: false },
      { label: "Ctrl+Alt+Shift+KeyP", metaKey: false, ctrlKey: true },
      { label: "Meta+Ctrl+Alt+Shift+KeyP", metaKey: true, ctrlKey: true },
    ];

    const out: Array<{
      label: string;
      isComposing: boolean;
      calls: number;
      defaultPrevented: boolean;
    }> = [];

    for (const chord of chords) {
      let calls = 0;
      const dispose = keys.registerCommandHandlers({
        annotate: () => {
          calls += 1;
        },
      });
      try {
        const ev = new KeyboardEvent("keydown", {
          key: "P",
          code: "KeyP",
          metaKey: chord.metaKey,
          ctrlKey: chord.ctrlKey,
          altKey: true,
          shiftKey: true,
          isComposing: true,
          bubbles: true,
          cancelable: true,
        });
        document.body.dispatchEvent(ev);
        out.push({
          label: chord.label,
          isComposing: ev.isComposing,
          calls,
          defaultPrevented: ev.defaultPrevented,
        });
      } finally {
        dispose();
      }
    }

    return out;
  });

  expect(results).toEqual([
    {
      label: "Meta+Alt+Shift+KeyP",
      isComposing: true,
      calls: 1,
      defaultPrevented: true,
    },
    {
      label: "Ctrl+Alt+Shift+KeyP",
      isComposing: true,
      calls: 1,
      defaultPrevented: true,
    },
    {
      label: "Meta+Ctrl+Alt+Shift+KeyP",
      isComposing: true,
      calls: 1,
      defaultPrevented: true,
    },
  ]);
});

test("sidebar adds an SSH project and switches hosts at the same path", async ({
  page,
}) => {
  const path = "/work/atlas";
  const existing = {
    alias: "build",
    polytoken_bin: "/bin/pt",
    data_path: "/data",
  };
  const hostRow = (alias: string) => ({
    host_id: "ssh:" + alias,
    label: alias,
    ssh_target: alias,
    is_local: false,
    connection_state: "connected",
  });
  const calls: Record<string, unknown>[] = [];
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap")
        data = {
          sessions: [{ ...session, project_path: path }],
          archived_recent: [],
          slash_commands: [],
          hosts: [hostRow("build")],
          client_store: { preferences: { ssh_hosts: [existing] } },
        };
      if (req.type === "configure_ssh_hosts")
        data = { hosts: [hostRow("build"), hostRow("dev")] };
      if (req.type === "list_projects")
        data = {
          roots: ["~/src"],
          projects: [
            {
              host_id: "local",
              project_path: path,
              project_name: "atlas",
              source: "active",
            },
          ],
        };
      if (req.type === "subscribe_session")
        data = { ...view, session_key: req.session_key };
      if (req.type === "create_session")
        data = {
          session: {
            ...session,
            session_key: "ssh:dev:b",
            session_id: "b",
            host_id: "ssh:dev",
            project_path: path,
            title: "Remote reader",
          },
        };
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
  await page.goto("/?pt_token=test");
  const add = page.getByRole("button", { name: "Add project", exact: true });
  const machine = page.getByLabel("Device or host");
  const input = page.getByLabel("Search projects or enter path");
  const local = page.locator('[data-project-group="local:/work/atlas"]');
  const remote = page.locator('[data-project-group="ssh:dev:/work/atlas"]');
  await add.click();
  await input.fill(path);
  await machine.selectOption("manage");
  await page.getByLabel("SSH host alias").fill("dev");
  await page.getByRole("button", { name: "Add host", exact: true }).click();
  await expect(machine).toHaveValue("ssh:dev");
  expect(calls.find((c) => c.type === "configure_ssh_hosts")?.hosts).toEqual([
    existing,
    { alias: "dev" },
  ]);
  await expect(page.locator("[data-pick-folder]")).toHaveCount(0);
  await expect(page.locator(".project-result")).toContainText("SSH · dev");
  await input.press("Enter");
  await expect(local).toBeVisible();
  await expect(local.locator(".project-host")).toHaveCount(0);
  await expect(remote.locator(".project-host")).toHaveText("dev");
  const composer = page.locator("[data-composer]");
  await composer.fill("Read this project");
  await page.keyboard.press("Meta+KeyP");
  await machine.selectOption("local");
  await input.press("Enter");
  await expect(page.locator("[data-composer-project]")).toHaveText("atlas");
  await expect(composer).toHaveText("Read this project");
  await expect(remote).toHaveCount(0);
  await page.keyboard.press("Meta+KeyP");
  await machine.selectOption("ssh:dev");
  await input.fill(path);
  await input.press("Enter");
  await expect(page.locator("[data-composer-project]")).toHaveText(
    "atlas · dev",
  );
  expect(calls.some((c) => c.type === "create_session")).toBe(false);
  await composer.press("Enter");
  await expect
    .poll(() => calls.find((c) => c.type === "create_session"))
    .toMatchObject({
      host_id: "ssh:dev",
      project_path: path,
    });
  await expect(remote.locator(".project-host")).toHaveText("dev");
  await local.locator("[data-project-new]").click();
  await expect(page.locator("[data-composer-project]")).toHaveText("atlas");
  await remote.locator("[data-project-new]").click();
  await expect(page.locator("[data-composer-project]")).toHaveText(
    "atlas · dev",
  );
});

test("remote project status follows host updates and retries through bootstrap", async ({ page }) => {
  const host = {
    host_id: "ssh:dev", label: "dev", ssh_target: "dev",
    is_local: false, connection_state: "connected",
  };
  const remote = {
    ...session, session_key: "ssh:dev:a", host_id: host.host_id,
    remote_host_label: "dev", project_path: "/work/atlas",
  };
  let refreshes = 0;
  let disconnect = () => {};
  let loseSession = () => {};
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    loseSession = () => ws.send(JSON.stringify({ event: {
      type: "sessions_updated",
      sessions: [{ ...remote, lifecycle: "disconnected" }],
      archived_recent: [],
    } }));
    disconnect = () => ws.send(JSON.stringify({ event: {
      type: "hosts_updated",
      hosts: [{ ...host, connection_state: "error", last_error: "Connection refused" }],
    } }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        refreshes++;
        data = { sessions: [remote], archived_recent: [], slash_commands: [], hosts: [host] };
      }
      if (req.type === "subscribe_session") data = { ...view, session_key: remote.session_key };
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
  await page.goto("/?pt_token=test");
  const project = page.locator('[data-project-host="ssh:dev"]');
  const badge = project.locator(".project-host");
  const add = project.locator("[data-project-new]");
  await expect(page.locator(".wb-host")).toHaveAttribute("aria-label", "SSH · dev");
  await expect(badge).toHaveAttribute("data-state", "connected");
  disconnect();
  await expect(badge).toHaveAccessibleName(/Connection refused.*Reconnect/);
  await expect(add).toBeDisabled();
  await expect(add).toHaveAttribute("title", /Connection refused/);
  await add.hover();
  await expect(page.getByRole("tooltip")).toContainText("Connection refused");
  await badge.click();
  await expect.poll(() => refreshes).toBeGreaterThan(1);
  await expect(add).toBeEnabled();
  loseSession();
  await expect(page.locator(".session .state")).toHaveAccessibleName("Disconnected");
  await project.hover();
  await project.getByRole("button", { name: /Project menu/ }).click();
  await expect(page.getByRole("menuitem", { name: "Reconnect" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Edit connection…" }).click();
  await expect(page.getByLabel("SSH host alias")).toHaveValue("dev");
});

test("Slice 5 (#9): new draft shows Project default on unknown destination and omits unset settings at launch", async ({
  page,
}) => {
  const calls: Array<Record<string, unknown>> = [];
  const alphaSession = {
    ...session,
    session_key: "local:alpha-1",
    session_id: "alpha-1",
    host_id: "local",
    project_path: "/work/alpha",
    project_name: "alpha",
    title: "Alpha Session",
  };
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      calls.push(req);
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [alphaSession],
          archived_recent: [],
          slash_commands: [],
          hosts: [
            {
              host_id: "local",
              label: "local",
              is_local: true,
              connection_state: "connected",
            },
          ],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          ...view,
          session_key: req.session_key,
          header: {
            ...view.header,
            cwd: "/work/alpha",
            project_cwd: "/work/alpha",
            active_model: "anthropic/claude-opus-4-6",
            active_facet: "plan",
            reasoning_effort: "high",
          },
          catalog: {
            ...view.catalog,
            models: [
              {
                locator: "anthropic/claude-opus-4-6",
                provider: "anthropic",
                reasoning_efforts: ["low", "medium", "high"],
              },
            ],
            facets: [
              { name: "execute", description: "Execute" },
              { name: "plan", description: "Plan" },
            ],
          },
        };
      } else if (req.type === "list_projects") {
        data = {
          projects: [
            {
              host_id: "local",
              host_label: "local",
              project_path: "/work/alpha",
              project_name: "alpha",
            },
            {
              host_id: "local",
              host_label: "local",
              project_path: "/work/beta",
              project_name: "beta",
            },
          ],
        };
      } else if (req.type === "create_session") {
        data = {
          session: {
            ...session,
            session_key: "local:beta-1",
            session_id: "beta-1",
            host_id: req.host_id,
            project_path: req.project_path,
            project_name: "beta",
            title: "Beta Session",
          },
        };
      } else if (req.type === "send_prompt") {
        data = {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.goto("/?pt_token=test");
  await expect(page.locator("[data-composer]")).toBeVisible();

  // Open new draft in alpha: sibling session is switched to plan / claude-opus-4-6,
  // but untouched draft must NOT treat sibling state or catalog order as project defaults.
  await page.getByRole("button", { name: "New session in alpha" }).click();
  await expect(page.locator("[data-composer-project]")).toHaveText("alpha");
  await expect(page.locator('[data-popup-trigger="model"]')).toContainText(
    "Model",
  );
  await expect(page.locator('[data-popup-trigger="facet"]')).toHaveText(
    "Facet",
  );

  // Retarget to /work/beta (unknown catalog) -> must NOT seed alpha's catalog or model/facet.
  await page.locator("[data-composer-project]").click();
  await page.getByLabel("Search projects or enter path").fill("beta");
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-composer-project]")).toHaveText("beta");
  await expect(page.locator('[data-popup-trigger="model"]')).toContainText(
    "Model",
  );
  await expect(page.locator('[data-popup-trigger="facet"]')).toHaveText(
    "Facet",
  );

  // Opening model popup on unknown destination shows empty-project fallback (no models from alpha, no "Project default").
  await page.locator('[data-popup-trigger="model"]').click();
  await expect(page.locator('[data-session-popup="model"]')).toContainText(
    "Start a session in this project to load available models.",
  );
  await expect(page.locator('[data-session-popup="model"]')).not.toContainText(
    "Project default",
  );
  await expect(page.locator('[data-session-popup="model"]')).not.toContainText(
    "claude-opus-4-6",
  );
  await page.keyboard.press("Escape");

  // Send first prompt -> create_session omits model, facet, and reasoning_effort!
  const composer = page.locator("[data-composer]");
  await composer.click();
  await composer.fill("Start beta with project defaults");
  await composer.press("Enter");

  await expect
    .poll(() => calls.find((c) => c.type === "create_session"))
    .toBeTruthy();
  const createReq = calls.find((c) => c.type === "create_session")!;
  expect(createReq.project_path).toBe("/work/beta");
  expect("model" in createReq).toBe(false);
  expect("facet" in createReq).toBe(false);
  expect("reasoning_effort" in createReq).toBe(false);
});

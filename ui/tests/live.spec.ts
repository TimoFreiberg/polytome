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
          dev_ui_feedback_enabled: true,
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
  await p.getByTitle("Point and comment").click();
  await p.locator(".markdown strong").click();
  await p.getByLabel("Reference comment").fill("Check again");
  await p.getByText("Add to draft").click();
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
  await expect(p.getByText("Checking files")).toHaveCount(0);
  await inProgBar.click();
  await expect(p.getByText("Checking files")).toBeVisible();
  await inProgBar.click();
  await expect(p.getByText("Checking files")).toHaveCount(0);
  emit({ ...delta, turn: { ...turn, turn_id: "t2" } });
  await expect(p.locator(".duration")).toHaveCount(2);
  await expect(p.getByText("Checking files")).toHaveCount(0);
  emit({
    type: "session_unknown_wire",
    session_key: "local:a",
    diagnostic: { id: "e", reason: "unknown_variant", raw_json: "{}" },
  });
  await expect(p.getByText("Unhandled wire message / field")).toBeVisible();
});
test("developer annotation pairs two comments with source and content", async ({
  page: p,
}) => {
  const { requests } = await host(p);
  await p.getByTitle("Point and comment").click();
  await p.getByRole("button", { name: "New session" }).click();
  await p.getByLabel("Reference comment").fill("Change the inset");
  await p.getByText("Add to draft").click();
  await p.getByTitle("Point and comment").click();
  await p.locator(".operator").click();
  await p.getByLabel("Reference comment").fill("Keep this aligned");
  await p.getByText("Add to draft").click();
  await expect(p.locator(".chip")).toHaveCount(2);
  await p.getByTitle("Send", { exact: true }).click();
  await expect
    .poll(() => String(requests.find((x) => x.type === "send_prompt")?.text))
    .toMatch(
      /Shell.tsx:\d+[\s\S]*Change the inset[\s\S]*What changed[\s\S]*Keep this aligned/,
    );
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
          dev_ui_feedback_enabled: true,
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
          dev_ui_feedback_enabled: true,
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

  await p.locator("[data-point]").click();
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
test("gui feedback button, hotkey, and slash command preserve multiline annotations, guard images, and handle errors/edits", async ({
  page: p,
}) => {
  const feedbackCalls: Array<{ text: string; context?: string }> = [];
  let failFeedback = false;
  let feedbackDelayMs = 0;
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage(async (m) => {
      const { req, id } = JSON.parse(String(m));
      let data: unknown = { applied: true, saved: true };
      if (req.type === "get_bootstrap")
        data = {
          sessions: [session],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          dev_ui_feedback_enabled: true,
        };
      if (req.type === "subscribe_session") data = view;
      if (req.type === "submit_gui_feedback") {
        if (feedbackDelayMs > 0)
          await new Promise((r) => setTimeout(r, feedbackDelayMs));
        if (failFeedback) {
          ws.send(
            JSON.stringify({
              id,
              res: {
                ok: false,
                error: { code: "io_error", message: "disk full" },
              },
            }),
          );
          return;
        }
        feedbackCalls.push({ text: req.text, context: req.context });
        data = { saved_path: "/tmp/test-feedback.md" };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
  await p.goto("/?pt_token=test");
  const edit = p.locator("[data-composer]");

  // 1. Slash command preserves multiline annotation boundaries and code indentation.
  const multiline =
    "/gui-feedback [Shell.tsx:12]\n> sidebar row\n  keep 2-space indent\n\n[Composer.tsx:88]\n> button";
  await edit.fill(multiline);
  await p.getByTitle("Send", { exact: true }).click();
  expect(feedbackCalls.length).toBe(1);
  expect(feedbackCalls[0].text).toBe(
    "[Shell.tsx:12]\n> sidebar row\n  keep 2-space indent\n\n[Composer.tsx:88]\n> button",
  );
  await expect(edit).toHaveText("");

  // 2. Attached image rejects feedback write and preserves both draft text and image.
  const png1x1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  await p.locator('input[type="file"]').setInputFiles({
    name: "shot.png",
    mimeType: "image/png",
    buffer: png1x1,
  });
  await edit.fill("Note with screenshot");
  await p.locator("[data-gui-feedback]").click();
  expect(feedbackCalls.length).toBe(1);
  await expect(p.locator(".notice")).toContainText("Remove attached images");
  await expect(edit).toHaveText("Note with screenshot");
  await expect(p.getByTitle("Remove image")).toHaveCount(1);
  await p.getByTitle("Remove image").click();

  // 3. Failed write keeps draft intact; recovery via hotkey succeeds.
  failFeedback = true;
  await p.locator("[data-gui-feedback]").click();
  await expect(p.locator(".notice")).toContainText("disk full");
  await expect(edit).toHaveText("Note with screenshot");

  failFeedback = false;
  await edit.focus();
  await p.keyboard.press("Meta+Shift+Enter");
  await expect(edit).toHaveText("");
  expect(feedbackCalls.length).toBe(2);
  expect(feedbackCalls[1].text).toBe("Note with screenshot");

  // 4. Editing a newer draft while feedback write is in flight preserves the newer draft.
  feedbackDelayMs = 450;
  await edit.fill("Batch one");
  await p.locator("[data-gui-feedback]").click();
  await edit.fill("Batch two still typing");
  await p.waitForTimeout(600);
  expect(feedbackCalls.length).toBe(3);
  expect(feedbackCalls[2].text).toBe("Batch one");
  await expect(edit).toHaveText("Batch two still typing");
});

test("system_notice markers fold into turn summary with readable body and persist expansion across snapshot replace", async ({
  page: p,
}) => {
  let emit = (_event: unknown) => {};
  const richTranscript = [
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
    {
      kind: "lifecycle_marker",
      id: "m-resume-dir",
      marker_type: "system_notice",
      label: "Resumed from a different directory",
      detail: {
        reason: "resumed_from_different_directory",
        slug: null,
        body: "Session project root: /Users/timo/dotfiles\nDirectory the session was resumed from: /",
      },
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
  // Non-system_notice marker ("Context compacted") remains top-level, while system_notice cards are hidden inside turn summary.
  await expect(p.getByText("Context compacted")).toBeVisible();
  await expect(
    p.getByText("Resumed from a different directory"),
  ).toHaveCount(0);
  await expect(p.getByText("File reference: bin/update")).toHaveCount(0);

  // Expanding turn summary reveals "Context · 4 items" collapsed by default.
  await p.locator(".duration").click();
  const contextSummary = p.locator("summary", { hasText: "Context · 4 items" });
  await expect(contextSummary).toBeVisible();
  await contextSummary.click();
  const resumedSummary = p.locator("summary", {
    hasText: "Resumed from a different directory",
  });
  await expect(resumedSummary).toBeVisible();
  await resumedSummary.click();
  await expect(
    p.locator("pre", { hasText: "Session project root: /Users/timo/dotfiles" }),
  ).toBeVisible();

  // Snapshot replacement keeps the turn expanded.
  emit({
    type: "session_snapshot_replaced",
    session_key: "local:a",
    reason: "resync",
    snapshot: richView,
  });
  await expect(
    p.locator("summary", { hasText: "Context · 4 items" }),
  ).toBeVisible();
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
  await p.locator("[data-point]").click();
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
    { ...session, session_key: "local:s1", session_id: "s1", title: "Alpha" },
    {
      ...session,
      session_key: "local:s2",
      session_id: "s2",
      title: "Beta",
      activity: { turn_in_flight: true },
      archive_risk: {
        requires_double_confirm: true,
        at_risk_items: ["active turn"],
      },
    },
    { ...session, session_key: "local:s3", session_id: "s3", title: "Gamma" },
    { ...session, session_key: "local:s4", session_id: "s4", title: "Delta" },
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
    "Stop and archive 2 sessions (1 active)?",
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
    "Stop and archive 2 sessions (2 active)?",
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
    "Stop and archive 3 sessions (1 active)?",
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
  await p.locator("[data-point]").click();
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
    .locator('[data-session-popup="model"] .effort-pills button', {
      hasText: "high",
    })
    .click();
  await expect(p.locator('[data-popup-trigger="model"]')).toContainText("high");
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

  await p.locator('[data-popup-trigger="goal"]').click();
  const goalArea = p.getByLabel("Goal description");
  await expect(goalArea).toHaveAttribute("rows", "5");
  await goalArea.fill(
    "Finish refactoring the remote shell multiplexer.\nVerify all integration tests pass before stopping.",
  );
  await p.getByRole("button", { name: "Set goal" }).click();
  await expect(p.locator('[data-popup-trigger="goal"]')).toContainText(
    "Finish refactoring",
  );
  await p.locator('[data-popup-trigger="goal"]').click();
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
  await expect(compactBtn).toHaveText("Click again");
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

  // Compact Session & MCP popover keeps advanced daemon controls tucked behind Advanced.
  await p.getByTitle("Open Session settings").click();
  const settingsPop = p.locator("[data-settings-popover]");
  await expect(settingsPop).toContainText("github");
  await expect(settingsPop.getByText("Notification autodrain")).toHaveCount(0);
  await settingsPop.getByRole("button", { name: "Advanced" }).click();
  await expect(settingsPop.getByText("Notification autodrain")).toBeVisible();
  await expect(settingsPop.getByLabel("Permission monitor")).toHaveValue(
    "bypass",
  );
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

  // Model via Meta+Shift+M -> ArrowRight changes effort to "low" -> ArrowDown -> Enter selects "openai/gpt-5.4" and returns focus to [data-composer].
  await p.keyboard.press("Meta+Shift+KeyM");
  await expect(p.locator('[data-session-popup="model"]')).toBeVisible();
  await p.keyboard.press("ArrowRight");
  await expect(p.locator('[data-popup-trigger="model"]')).toContainText("low");
  await p.keyboard.press("ArrowDown");
  await p.keyboard.press("Enter");
  await expect(p.locator('[data-popup-trigger="model"]')).toContainText(
    "openai/gpt-5.4",
  );
  await expect(composer).toBeFocused();

  // MCP popup via Meta+Shift+S -> highlights [data-mcp-primary="github"] (works in WebKit where buttons don't take activeElement!) -> Enter disables -> Escape closes and returns focus to [data-composer].
  await p.keyboard.press("Meta+Shift+KeyS");
  const mcpPop = p.locator("[data-settings-popover]");
  await expect(mcpPop).toBeVisible();
  const ghToggle = mcpPop.locator('[data-mcp-primary="github"]');
  await expect(ghToggle).toHaveAttribute("data-kbd-focus", "true");
  await p.keyboard.press("Enter");
  await expect(ghToggle).toHaveText("Enable");
  await p.keyboard.press("Escape");
  await expect(mcpPop).toHaveCount(0);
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
  // While set_facet is still in flight, open Goal popup and type a draft!
  await p.locator('[data-popup-trigger="goal"]').click();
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

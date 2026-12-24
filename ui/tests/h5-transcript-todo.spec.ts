import { test, expect, type Page } from "@playwright/test";

const BASE_HEADER = {
  title: "H5 Hardening",
  title_is_manual: false,
  starred: false,
  cwd: "/tmp/h5-demo",
  project_cwd: "/tmp/h5-demo",
  active_facet: "execute",
  active_model: "gpt-5.4",
  model_options: {},
  permission_monitor: "ask",
  notification_autodrain: false,
};

function makeSummary(turnInFlight: boolean) {
  return {
    session_key: "local:h5",
    host_id: "local",
    remote_host_label: null,
    session_id: "s-h5",
    project_path: "/tmp/h5-demo",
    project_name: "h5-demo",
    title: "H5 Hardening",
    starred: false,
    lifecycle: "live",
    activity: {
      turn_in_flight: turnInFlight,
      active_job_count: 0,
      active_service_count: 0,
      waiting_interrogative: null,
      unread_completion: false,
      discreet_error: null,
    },
    warm_cache: { state: "unknown" },
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  };
}

function makeTurn(
  id: string,
  prompt: string,
  answer: string,
  inProgress = false,
) {
  return {
    kind: "turn",
    turn_id: id,
    generation: 1,
    prompt_id: "p-" + id,
    user_prompt: { text: prompt, images_count: 0 },
    activity_groups: [],
    pre_answer_prose: [],
    final_answer_markdown: answer,
    completion: inProgress
      ? { state: "in_progress", started_at_ms: Date.now() - 400 }
      : {
          state: "completed",
          started_at_ms: Date.now() - 2000,
          ended_at_ms: Date.now() - 1000,
          duration_ms: 1000,
        },
    started_at_ms: Date.now() - 2000,
    ended_at_ms: inProgress ? null : Date.now() - 1000,
  };
}

async function setupH5Mock(
  page: Page,
  opts: {
    turns: unknown[];
    todos?: unknown[];
    turnInFlight?: boolean;
    hasOlderHistory?: boolean;
    olderTurns?: unknown[];
  },
) {
  let emit!: (ev: Record<string, unknown>) => void;
  let currentTurns = [...opts.turns];
  let hasOlder = !!opts.hasOlderHistory;
  let inFlight = !!opts.turnInFlight;
  let queueSeq = 0;
  const sentPrompts: Array<{ text: string; disposition: string }> = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (ev) => ws.send(JSON.stringify({ event: ev }));
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary(!!opts.turnInFlight)],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: "local:h5",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: currentTurns,
          has_older_history: hasOlder,
          oldest_history_token: hasOlder ? "tok-old-1" : null,
          interrogatives: [],
          fyi_updates: [],
          queued_inputs: [],
          attached: {
            jobs: [],
            todos: opts.todos ?? [],
            surfaces: [],
            flags: [],
            artifacts: [],
          },
          catalog: {
            catalog_revision: "1",
            context_clear_disabled: false,
            models: [],
            model_groups: [],
            facets: [],
            skills: [],
            subagents: [],
            mcp_servers: [],
            plugins: [],
          },
        };
      } else if (req.type === "load_older_history") {
        hasOlder = false;
        currentTurns = [...(opts.olderTurns ?? []), ...currentTurns];
        data = {
          session_key: "local:h5",
          prepended_items: opts.olderTurns ?? [],
          has_older_history: false,
          oldest_history_token: null,
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:h5", entries: [] };
      } else if (req.type === "send_prompt") {
        const disposition = inFlight ? "queued" : "accepted";
        queueSeq += 1;
        sentPrompts.push({ text: String(req.text ?? ""), disposition });
        data = {
          client_draft_id: req.client_draft_id,
          disposition,
          queue_item_id: disposition === "queued" ? `q-${queueSeq}` : null,
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  return {
    emit: (ev: Record<string, unknown>) => emit(ev),
    setTurnInFlight: (next: boolean) => {
      inFlight = next;
    },
    sentPrompts,
  };
}

test("H5: incremental block Markdown, selection stability, hidden-doc SmoothMarkdown flush, and folded-prompt Cmd+F aria-expanded", async ({
  page,
}) => {
  const longPrompt =
    "Line of context for folded prompt.\n".repeat(16) + "HIDDEN_NEEDLE_H5";
  const initialStream =
    "Intro line.\n\n```ts\nconst answer = 42;\n```\n\nTail alpha paragraph.";
  const liveTurn = makeTurn("t-stream", "Stream code", initialStream, true);

  const mock = await setupH5Mock(page, {
    turns: [makeTurn("t-long", longPrompt, "Short reply."), liveTurn],
    turnInFlight: true,
  });

  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async () => undefined },
    });
  });

  await page.goto("/?pt_token=test");
  const streamTurn = page.locator('[data-turn="t-stream"]');
  const copyBtn = streamTurn.locator("[data-copy-code]");
  await expect(copyBtn).toBeVisible();
  await expect(streamTurn.locator(".markdown")).toContainText(
    "Tail alpha paragraph.",
  );

  // 1. Mark the first <pre> DOM node and click Copy -> title becomes "Copied".
  await streamTurn.locator("pre").first().evaluate((pre) => {
    (pre as unknown as Record<string, string>).__h5Node = "preserved";
  });
  await copyBtn.click();
  await expect(copyBtn).toHaveAttribute("title", "Copied");

  // 2. Select "alpha" in the paragraph AFTER the .code-lang ("ts") block.
  await streamTurn.evaluate((turnEl) => {
    const p = Array.from(turnEl.querySelectorAll(".markdown p")).find((el) =>
      el.textContent?.includes("Tail alpha"),
    );
    if (!p || !p.firstChild) throw new Error("missing tail paragraph");
    const tn = p.firstChild as Text;
    const idx = tn.data.indexOf("alpha");
    const r = document.createRange();
    r.setStart(tn, idx);
    r.setEnd(tn, idx + "alpha".length);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  });

  // Stream more text into the tail paragraph.
  const nextStream = initialStream + " More streamed words.";
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:h5",
    fyi_updates: [],
    queued_inputs: [],
    turn: { ...liveTurn, final_answer_markdown: nextStream },
  });
  await expect(streamTurn.locator(".markdown")).toContainText(
    "More streamed words.",
  );

  // Earlier <pre> DOM node and Copy button "Copied" state must be preserved!
  const preserved = await streamTurn
    .locator("pre")
    .first()
    .evaluate((pre) => (pre as unknown as Record<string, string>).__h5Node);
  expect(preserved).toBe("preserved");
  await expect(copyBtn).toHaveAttribute("title", "Copied");

  // Selection after .code-lang must not drift forward!
  const selectedText = await page.evaluate(
    () => window.getSelection()?.toString() ?? "",
  );
  expect(selectedText).toBe("alpha");

  // 3. SmoothMarkdown snaps immediately when document.hidden is true.
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const hugeSuffix = " " + "Occluded chunk ".repeat(45) + "END_OCCLUDED_H5";
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:h5",
    fyi_updates: [],
    queued_inputs: [],
    turn: { ...liveTurn, final_answer_markdown: nextStream + hugeSuffix },
  });
  await expect(streamTurn.locator(".markdown")).toContainText(
    "END_OCCLUDED_H5",
  );
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => false,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });

  // 4. Folded prompt aria-expanded + aria-label stay synced on Cmd+F reveal.
  const toggleBtn = page.locator('[data-turn="t-long"] .prompt-toggle');
  await expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
  await expect(toggleBtn).toHaveAttribute("aria-label", "Expand prompt");
  await expect(toggleBtn).toHaveText("");

  await page.keyboard.press("Meta+f");
  const findInput = page.locator("[data-find-input]");
  await expect(findInput).toBeVisible();
  await findInput.fill("HIDDEN_NEEDLE_H5");

  await expect(
    page.locator('[data-turn="t-long"] .operator.prompt-folded'),
  ).toHaveCount(0);
  await expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
  await expect(toggleBtn).toHaveAttribute("aria-label", "Collapse prompt");
  await expect(toggleBtn).toHaveText("");

  await page.keyboard.press("Escape");
  await expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
  await expect(toggleBtn).toHaveAttribute("aria-label", "Expand prompt");
});

test("H5: ResizeObserver scroll-pinning, jump-pill threshold, history prepend stability, and TodoBar unknown status + idle spinner", async ({
  page,
}) => {
  const filler = "Paragraph of history content for scrolling.\n\n".repeat(10);
  const liveTurn = makeTurn("t-3", "Latest prompt", filler, true);
  const mock = await setupH5Mock(page, {
    turns: [
      makeTurn("t-1", "First prompt", filler),
      makeTurn("t-2", "Second prompt", filler),
      liveTurn,
    ],
    olderTurns: [
      makeTurn("t-old-1", "Older 1", filler),
      makeTurn("t-old-2", "Older 2", filler),
    ],
    hasOlderHistory: true,
    turnInFlight: true,
    todos: [
      {
        id: "td-live",
        title: "Streaming step",
        status: "in_progress",
        depends_on: [],
      },
      {
        id: "td-weird",
        title: "Mystery step",
        status: "paused_upstream",
        depends_on: [],
      },
    ],
  });

  await page.setViewportSize({ width: 1100, height: 680 });
  await page.goto("/?pt_token=test");
  const thread = page.locator('[data-pane="chat"] .thread');
  await expect(page.locator('[data-turn="t-3"]')).toBeVisible();

  // 1. Jump-pill threshold separation: 40px up hides pill; 220px up shows pill.
  await thread.evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 40);
    el.dispatchEvent(new Event("scroll"));
  });
  await expect(page.locator("[data-jump-latest]")).toHaveCount(0);

  await thread.evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 240);
    el.dispatchEvent(new Event("scroll"));
  });
  await expect(page.locator("[data-jump-latest]")).toBeVisible();

  // 2. Layout shrink bringing viewport near bottom must NOT hijack follow = true.
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:h5",
    fyi_updates: [],
    queued_inputs: [],
    turn: { ...liveTurn, final_answer_markdown: "Shrunk briefly." },
  });
  await expect(page.locator('[data-turn="t-3"] .markdown')).toHaveText(
    "Shrunk briefly.",
  );
  // Now grow turn again: if follow had been hijacked, scrollTop would pin to bottom.
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:h5",
    fyi_updates: [],
    queued_inputs: [],
    turn: {
      ...liveTurn,
      final_answer_markdown: filler + filler + "GROWN_TAIL_H5",
    },
  });
  await expect(page.locator('[data-turn="t-3"] .markdown')).toContainText(
    "GROWN_TAIL_H5",
  );
  const distAfterGrow = await thread.evaluate(
    (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
  );
  expect(distAfterGrow).toBeGreaterThan(150);

  // Clicking jump-to-latest scrolls to bottom and focuses .thread.
  await page.locator("[data-jump-latest]").click();
  await expect(page.locator("[data-jump-latest]")).toHaveCount(0);
  await expect(thread).toBeFocused();

  // 3. Load older history while follow === true does not jump back to bottom.
  await page.getByRole("button", { name: "Load older history" }).click();
  await expect(page.locator('[data-turn="t-old-1"]')).toBeVisible();
  const distAfterPrepend = await thread.evaluate(
    (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
  );
  expect(distAfterPrepend).toBeGreaterThan(100);

  // 4. TodoBar renders circular progress donut, surfaces unknown status explicitly, hides active title when expanded, shimmers while in-flight, and stops stale spinner when turn goes idle.
  const todoBar = page.locator("[data-todo-bar]");
  await expect(todoBar.locator("[data-todo-progress-ring]")).toBeVisible();
  const activeCollapsed = todoBar.locator("[data-todo-bar-active]");
  await expect(activeCollapsed).toBeVisible();
  await expect(activeCollapsed).toHaveClass(/\bis-shimmer\b/);

  await todoBar.locator("[data-todo-bar-toggle]").click();
  await expect(todoBar.locator("[data-todo-bar-active]")).toHaveCount(0);
  const weirdItem = todoBar.locator('[data-todo-item="td-weird"]');
  await expect(weirdItem).toHaveAttribute("data-todo-status", "unknown");
  await expect(
    weirdItem.locator('[data-todo-unknown-status="paused_upstream"]'),
  ).toHaveText("paused_upstream");

  const liveTodo = todoBar.locator('[data-todo-item="td-live"]');
  await expect(liveTodo.locator("svg.spin")).toHaveCount(1);

  // Finish the turn and mark session idle -> spinner and shimmer stop!
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:h5",
    fyi_updates: [],
    queued_inputs: [],
    turn: makeTurn("t-3", "Latest prompt", "All done.", false),
  });
  mock.emit({
    type: "sessions_updated",
    sessions: [makeSummary(false)],
  });
  await expect(liveTodo.locator("svg.spin")).toHaveCount(0);
  await todoBar.locator("[data-todo-bar-toggle]").click();
  await expect(todoBar.locator("[data-todo-bar-active]")).not.toHaveClass(/\bis-shimmer\b/);
});

test("FR #3: Enter submit keeps composer focused with no transcript highlight border", async ({
  page,
}) => {
  const filler = "Scrollable transcript paragraph for focus check.\n\n".repeat(
    18,
  );
  const liveTurn = makeTurn("t-live", "Active prompt", filler, true);
  const mock = await setupH5Mock(page, {
    turns: [
      makeTurn("t-1", "First prompt", filler),
      makeTurn("t-2", "Second prompt", filler),
      liveTurn,
    ],
    turnInFlight: true,
  });

  await page.setViewportSize({ width: 1100, height: 680 });
  await page.goto("/?pt_token=test");

  const thread = page.locator('[data-pane="chat"] .thread');
  const composer = page.locator("[data-composer]");
  await expect(page.locator('[data-turn="t-live"]')).toBeVisible();

  const readThreadOutline = () =>
    thread.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        outlineStyle: cs.outlineStyle,
        outlineWidth: cs.outlineWidth,
        matchesFocusVisible: el.matches(":focus-visible"),
      };
    });

  // 1. Busy/queued session: scroll up, send via Enter -> resumes follow, keeps composer focused, no border on .thread.
  await thread.evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 260);
    el.dispatchEvent(new Event("scroll"));
  });
  await expect(page.locator("[data-jump-latest]")).toBeVisible();

  await composer.click();
  await expect(composer).toBeFocused();
  await page.keyboard.type("Queued follow-up");
  await page.keyboard.press("Enter");

  await expect.poll(() => mock.sentPrompts.length).toBe(1);
  expect(mock.sentPrompts[0]).toEqual({
    text: "Queued follow-up",
    disposition: "queued",
  });
  await expect(page.locator("[data-jump-latest]")).toHaveCount(0);
  await expect(composer).toBeFocused();
  await expect(thread).not.toBeFocused();
  expect((await readThreadOutline()).outlineStyle).toBe("none");

  // 2. Idle session: scroll up, send via Enter -> resumes follow, keeps composer focused, no border on .thread.
  mock.setTurnInFlight(false);
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:h5",
    fyi_updates: [],
    queued_inputs: [],
    turn: makeTurn("t-live", "Active prompt", filler, false),
  });
  mock.emit({
    type: "sessions_updated",
    sessions: [makeSummary(false)],
  });

  await thread.evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 260);
    el.dispatchEvent(new Event("scroll"));
  });
  await expect(page.locator("[data-jump-latest]")).toBeVisible();

  await composer.click();
  await expect(composer).toBeFocused();
  await page.keyboard.type("Idle follow-up");
  await page.keyboard.press("Enter");

  await expect.poll(() => mock.sentPrompts.length).toBe(2);
  expect(mock.sentPrompts[1]).toEqual({
    text: "Idle follow-up",
    disposition: "accepted",
  });
  await expect(page.locator("[data-jump-latest]")).toHaveCount(0);
  await expect(composer).toBeFocused();
  await expect(thread).not.toBeFocused();
  expect((await readThreadOutline()).outlineStyle).toBe("none");

  // 3. Clicking the transcript or using Jump-to-latest pill leaves no outline on .thread.
  await thread.click({ position: { x: 40, y: 40 } });
  expect((await readThreadOutline()).outlineStyle).toBe("none");

  await thread.evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 260);
    el.dispatchEvent(new Event("scroll"));
  });
  const jumpPill = page.locator("[data-jump-latest]");
  await expect(jumpPill).toBeVisible();
  await jumpPill.focus();
  await page.keyboard.press("Enter");
  await expect(jumpPill).toHaveCount(0);
  await expect(thread).toBeFocused();
  expect((await readThreadOutline()).outlineStyle).toBe("none");
});

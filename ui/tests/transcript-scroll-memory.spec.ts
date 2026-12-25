import { test, expect, type Page } from "@playwright/test";

function makeSummary(sessionKey: string, title: string, sessionId: string) {
  return {
    session_key: sessionKey,
    host_id: "local",
    remote_host_label: null,
    session_id: sessionId,
    project_path: "/tmp/scroll-demo",
    project_name: "scroll-demo",
    title,
    starred: false,
    lifecycle: "live",
    activity: {
      turn_in_flight: false,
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

function makeHeader(title: string) {
  return {
    title,
    title_is_manual: false,
    starred: false,
    cwd: "/tmp/scroll-demo",
    project_cwd: "/tmp/scroll-demo",
    active_facet: "execute",
    active_model: "gpt-5.4",
    model_options: {},
    permission_monitor: "ask",
    notification_autodrain: false,
  };
}

function makeTurn(id: string, prompt: string, answer: string) {
  return {
    kind: "turn",
    turn_id: id,
    generation: 1,
    prompt_id: "p-" + id,
    user_prompt: { text: prompt, images_count: 0 },
    activity_groups: [],
    pre_answer_prose: [],
    final_answer_markdown: answer,
    completion: {
      state: "completed",
      started_at_ms: Date.now() - 2000,
      ended_at_ms: Date.now() - 1000,
      duration_ms: 1000,
    },
    started_at_ms: Date.now() - 2000,
    ended_at_ms: Date.now() - 1000,
  };
}

function makeLongParagraphs(tag: string, count: number): string {
  return Array.from(
    { length: count },
    (_, i) =>
      `${tag} paragraph ${i + 1}: Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.`,
  ).join("\n\n");
}

async function setupTwoSessionMock(
  page: Page,
  opts: {
    getSessionATurns: (subscribeCount: number) => unknown[];
    sessionBTurns: unknown[];
    onSendPrompt?: (
      req: {
        session_key: string;
        client_draft_id: string;
        text: string;
      },
      emit: (ev: Record<string, unknown>) => void,
    ) => void;
  },
) {
  let emit!: (ev: Record<string, unknown>) => void;
  let sessionASubscribeCount = 0;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (ev) => ws.send(JSON.stringify({ event: ev }));
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            makeSummary("local:alpha", "Session Alpha", "s-alpha"),
            makeSummary("local:beta", "Session Beta", "s-beta"),
          ],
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
        const isAlpha = req.session_key === "local:alpha";
        const transcript = isAlpha
          ? opts.getSessionATurns(++sessionASubscribeCount)
          : opts.sessionBTurns;
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: makeHeader(isAlpha ? "Session Alpha" : "Session Beta"),
          transcript,
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [],
          fyi_updates: [],
          queued_inputs: [],
          attached: {
            jobs: [],
            todos: [],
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
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      } else if (req.type === "send_prompt") {
        data = {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        opts.onSendPrompt?.(req, emit);
        return;
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  return {
    emit: (ev: Record<string, unknown>) => emit(ev),
    getSubscribeCount: () => sessionASubscribeCount,
  };
}

test("bottom-pinned session stays pinned across session switch while transcript grows asynchronously", async ({
  page,
}) => {
  const fullTurns = [
    makeTurn("a-1", "Alpha turn 1", makeLongParagraphs("A1", 10)),
    makeTurn("a-2", "Alpha turn 2", makeLongParagraphs("A2", 10)),
    makeTurn("a-3", "Alpha turn 3", makeLongParagraphs("A3", 10)),
  ];
  const initialResubscribeTurns = [
    makeTurn("a-1", "Alpha turn 1", makeLongParagraphs("A1", 4)),
    makeTurn("a-2", "Alpha turn 2", makeLongParagraphs("A2", 4)),
  ];
  const betaTurns = [
    makeTurn("b-1", "Beta turn 1", "Short beta transcript."),
  ];

  const mock = await setupTwoSessionMock(page, {
    getSessionATurns: (count) =>
      count === 1 ? fullTurns : initialResubscribeTurns,
    sessionBTurns: betaTurns,
  });

  await page.setViewportSize({ width: 1100, height: 680 });
  await page.goto("/?pt_token=test");

  const thread = page.locator('[data-pane="chat"] .thread');
  await expect(page.locator('[data-turn="a-3"]')).toBeVisible();

  // Confirm Session Alpha starts pinned to the bottom.
  await expect
    .poll(() =>
      thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
    )
    .toBeLessThanOrEqual(24);
  await expect(page.locator("[data-jump-latest]")).toHaveCount(0);

  // Switch to Session Beta.
  await page.locator(".session", { hasText: "Session Beta" }).click();
  await expect(page.locator('[data-turn="b-1"]')).toBeVisible();

  // Return to Session Alpha (initially returns shorter content).
  await page.locator(".session", { hasText: "Session Alpha" }).click();
  await expect(page.locator('[data-turn="a-2"]')).toBeVisible();

  // Grow Session Alpha asynchronously across multiple updates + fire a scroll event
  // after layout growth (the exact race that previously flipped follow = false).
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:alpha",
    fyi_updates: [],
    queued_inputs: [],
    turn: fullTurns[1],
  });
  await page.waitForTimeout(40);
  await thread.evaluate((el) => {
    el.dispatchEvent(new Event("scroll"));
  });
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:alpha",
    fyi_updates: [],
    queued_inputs: [],
    turn: fullTurns[2],
  });

  await expect(page.locator('[data-turn="a-3"]')).toBeVisible();
  await expect
    .poll(() =>
      thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
    )
    .toBeLessThanOrEqual(24);
  await expect(page.locator("[data-jump-latest]")).toHaveCount(0);

  // Switch away and back a second time: still pinned to bottom after async growth.
  await page.locator(".session", { hasText: "Session Beta" }).click();
  await expect(page.locator('[data-turn="b-1"]')).toBeVisible();
  await page.locator(".session", { hasText: "Session Alpha" }).click();
  await expect(page.locator('[data-turn="a-2"]')).toBeVisible();
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:alpha",
    fyi_updates: [],
    queued_inputs: [],
    turn: fullTurns[2],
  });
  await expect(page.locator('[data-turn="a-3"]')).toBeVisible();
  await expect
    .poll(() =>
      thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
    )
    .toBeLessThanOrEqual(24);
  await expect(page.locator("[data-jump-latest]")).toHaveCount(0);
});

test("scrolled-up session restores saved scrollTop across session switch even when content height settles asynchronously", async ({
  page,
}) => {
  const fullTurns = [
    makeTurn("a-1", "Alpha turn 1", makeLongParagraphs("A1", 12)),
    makeTurn("a-2", "Alpha turn 2", makeLongParagraphs("A2", 12)),
    makeTurn("a-3", "Alpha turn 3", makeLongParagraphs("A3", 12)),
    makeTurn("a-4", "Alpha turn 4", makeLongParagraphs("A4", 12)),
  ];
  // On returning to Alpha, start with just a short turn so initial scrollTop
  // clamps far below the saved target before remaining turns render.
  const clampedInitialTurns = [
    makeTurn("a-1", "Alpha turn 1", makeLongParagraphs("A1", 2)),
  ];
  const betaTurns = [
    makeTurn("b-1", "Beta turn 1", "Short beta transcript."),
  ];

  const mock = await setupTwoSessionMock(page, {
    getSessionATurns: (count) =>
      count === 1 ? fullTurns : clampedInitialTurns,
    sessionBTurns: betaTurns,
  });

  await page.setViewportSize({ width: 1100, height: 680 });
  await page.goto("/?pt_token=test");

  const thread = page.locator('[data-pane="chat"] .thread');
  await expect(page.locator('[data-turn="a-4"]')).toBeVisible();

  // Scroll partway up in Session Alpha with real user wheel input and verify we are unpinned.
  await thread.hover();
  await page.mouse.wheel(0, -1600);
  await expect(page.locator("[data-jump-latest]")).toBeVisible();
  const targetTop = await thread.evaluate((el) => el.scrollTop);
  expect(targetTop).toBeGreaterThan(200);

  // Switch to Session Beta.
  await page.locator(".session", { hasText: "Session Beta" }).click();
  await expect(page.locator('[data-turn="b-1"]')).toBeVisible();

  // Return to Session Alpha: initial height is much smaller than targetTop,
  // so scrollTop clamps on mount.
  await page.locator(".session", { hasText: "Session Alpha" }).click();
  await expect(page.locator('[data-turn="a-1"]')).toBeVisible();

  // Verify initial clamp actually happened (maxScroll < targetTop).
  const initialMaxScroll = await thread.evaluate(
    (el) => el.scrollHeight - el.clientHeight,
  );
  expect(initialMaxScroll).toBeLessThan(targetTop);

  // Dispatch a scroll event while clamped (previously cleared lockedRestoreTop
  // and overwrote savedScrollState with the clamped scrollTop).
  await thread.evaluate((el) => {
    el.dispatchEvent(new Event("scroll"));
  });

  // Stream the remaining content across frames so scrollHeight grows past targetTop.
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:alpha",
    fyi_updates: [],
    queued_inputs: [],
    turn: fullTurns[0],
  });
  await page.waitForTimeout(30);
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:alpha",
    fyi_updates: [],
    queued_inputs: [],
    turn: fullTurns[1],
  });
  await page.waitForTimeout(30);
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:alpha",
    fyi_updates: [],
    queued_inputs: [],
    turn: fullTurns[2],
  });
  await page.waitForTimeout(30);
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:alpha",
    fyi_updates: [],
    queued_inputs: [],
    turn: fullTurns[3],
  });

  await expect(page.locator('[data-turn="a-4"]')).toBeVisible();
  await expect
    .poll(() => thread.evaluate((el) => el.scrollTop))
    .toBeGreaterThanOrEqual(targetTop - 8);
  await expect
    .poll(() => thread.evaluate((el) => el.scrollTop))
    .toBeLessThanOrEqual(targetTop + 8);
  await expect(page.locator("[data-jump-latest]")).toBeVisible();

  // After user interacts with wheel, lockedRestoreTop is cleared and user's new
  // scroll position is respected on subsequent layout changes.
  await thread.hover();
  await page.mouse.wheel(0, -240);
  await expect
    .poll(() => thread.evaluate((el) => el.scrollTop))
    .toBeLessThan(targetTop - 50);
  const afterWheelTop = await thread.evaluate((el) => el.scrollTop);
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:alpha",
    fyi_updates: [],
    queued_inputs: [],
    turn: makeTurn("a-5", "Alpha turn 5", makeLongParagraphs("A5", 6)),
  });
  await expect(page.locator('[data-turn="a-5"]')).toBeVisible();
  const topAfterNewTurn = await thread.evaluate((el) => el.scrollTop);
  expect(Math.abs(topAfterNewTurn - afterWheelTop)).toBeLessThanOrEqual(20);
});

test("continuous streaming updates do not keep unpinned session locked to stale pixel offset on late resize above viewport", async ({
  page,
}) => {
  const fullTurns = [
    makeTurn("a-1", "Alpha turn 1", makeLongParagraphs("A1", 10)),
    makeTurn("a-2", "Alpha turn 2", makeLongParagraphs("A2", 10)),
    makeTurn("a-3", "Alpha turn 3", makeLongParagraphs("A3", 10)),
    makeTurn("a-4", "Alpha turn 4", makeLongParagraphs("A4", 10)),
  ];
  const betaTurns = [
    makeTurn("b-1", "Beta turn 1", "Short beta transcript."),
  ];

  const mock = await setupTwoSessionMock(page, {
    getSessionATurns: () => fullTurns,
    sessionBTurns: betaTurns,
  });

  await page.setViewportSize({ width: 1100, height: 680 });
  await page.goto("/?pt_token=test");

  const thread = page.locator('[data-pane="chat"] .thread');
  await expect(page.locator('[data-turn="a-4"]')).toBeVisible();

  // Scroll partway up in Session Alpha with real user wheel input so a-1 is above the viewport and a-2/a-3 are in view.
  await thread.hover();
  await page.mouse.wheel(0, -1600);
  await expect(page.locator("[data-jump-latest]")).toBeVisible();
  const targetTop = await thread.evaluate((el) => el.scrollTop);
  expect(targetTop).toBeGreaterThan(200);

  // Switch to Session Beta and return to Session Alpha.
  await page.locator(".session", { hasText: "Session Beta" }).click();
  await expect(page.locator('[data-turn="b-1"]')).toBeVisible();
  await page.locator(".session", { hasText: "Session Alpha" }).click();
  await expect(page.locator('[data-turn="a-4"]')).toBeVisible();

  // Emit continuous streaming updates faster than the 150ms settle timer (>300ms total).
  let streamedAnswer = fullTurns[3].final_answer_markdown;
  for (let i = 1; i <= 7; i++) {
    streamedAnswer += `\n\nStreamed chunk ${i}: continuous output arriving below the viewport.`;
    mock.emit({
      type: "session_turn_delta",
      session_key: "local:alpha",
      fyi_updates: [],
      queued_inputs: [],
      turn: makeTurn("a-4", "Alpha turn 4", streamedAnswer),
    });
    await page.waitForTimeout(50);
  }

  // Locate the first visible reading-anchor element inside the viewport and record its offset relative to .thread.
  const beforeResize = await thread.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const candidates = Array.from(
      el.querySelectorAll<HTMLElement>(
        ".operator, .duration, .markdown > *, .activity details > summary, .code-block",
      ),
    );
    const anchor = candidates.find((node) => {
      const r = node.getBoundingClientRect();
      return r.height > 0 && r.bottom > box.top + 6;
    });
    if (!anchor) return null;
    anchor.setAttribute("data-test-anchor", "1");
    return {
      scrollTop: el.scrollTop,
      anchorOffsetTop: anchor.getBoundingClientRect().top - box.top,
    };
  });
  expect(beforeResize).not.toBeNull();
  expect(Math.abs(beforeResize!.scrollTop - targetTop)).toBeLessThanOrEqual(8);

  // Simulate a late resize (e.g. image load / content reflow) above the viewport in turn a-1,
  // while another streaming update arrives in turn a-4.
  const resizeDelta = 240;
  await page.evaluate((delta) => {
    const turn1 = document.querySelector<HTMLElement>(
      '[data-turn="a-1"] .markdown',
    );
    if (!turn1) throw new Error("missing turn a-1");
    const spacer = document.createElement("div");
    spacer.style.height = `${delta}px`;
    turn1.appendChild(spacer);
  }, resizeDelta);

  streamedAnswer += "\n\nStreamed chunk 8: update right after late resize.";
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:alpha",
    fyi_updates: [],
    queued_inputs: [],
    turn: makeTurn("a-4", "Alpha turn 4", streamedAnswer),
  });

  // Reading anchor should stay fixed in the viewport and scrollTop should advance by ~resizeDelta
  // rather than snapping back to the stale targetTop pixel offset.
  await expect
    .poll(() => thread.evaluate((el) => el.scrollTop))
    .toBeGreaterThanOrEqual(targetTop + resizeDelta - 24);

  const afterResize = await thread.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const anchor = el.querySelector<HTMLElement>('[data-test-anchor="1"]');
    if (!anchor) return null;
    return {
      scrollTop: el.scrollTop,
      anchorOffsetTop: anchor.getBoundingClientRect().top - box.top,
    };
  });
  expect(afterResize).not.toBeNull();
  expect(
    Math.abs(afterResize!.anchorOffsetTop - beforeResize!.anchorOffsetTop),
  ).toBeLessThanOrEqual(8);
});

test("sending a multi-line prompt keeps transcript pinned to bottom as composer shrinks and new turn renders", async ({
  page,
}) => {
  const fullTurns = [
    makeTurn("a-1", "Alpha turn 1", makeLongParagraphs("A1", 10)),
    makeTurn("a-2", "Alpha turn 2", makeLongParagraphs("A2", 10)),
    makeTurn("a-3", "Alpha turn 3", makeLongParagraphs("A3", 10)),
  ];
  const betaTurns = [
    makeTurn("b-1", "Beta turn 1", "Short beta transcript."),
  ];

  let sentText = "";
  const mock = await setupTwoSessionMock(page, {
    getSessionATurns: () => fullTurns,
    sessionBTurns: betaTurns,
    onSendPrompt: (req, emit) => {
      sentText = req.text;
      emit({
        type: "session_turn_delta",
        session_key: req.session_key,
        fyi_updates: [],
        queued_inputs: [],
        turn: {
          kind: "turn",
          turn_id: "a-sent",
          generation: 1,
          prompt_id: "p-a-sent",
          user_prompt: { text: req.text, images_count: 0 },
          activity_groups: [],
          pre_answer_prose: [],
          final_answer_markdown: "",
          completion: {
            state: "in_progress",
            started_at_ms: Date.now(),
            ended_at_ms: null,
            duration_ms: null,
          },
          started_at_ms: Date.now(),
          ended_at_ms: null,
        },
      });
    },
  });

  await page.setViewportSize({ width: 1100, height: 680 });
  await page.goto("/?pt_token=test");

  const thread = page.locator('[data-pane="chat"] .thread');
  const composer = page.locator("[data-composer]");
  await expect(page.locator('[data-turn="a-3"]')).toBeVisible();

  // Confirm transcript starts pinned to the bottom.
  const bottomGap = () =>
    thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(bottomGap).toBeLessThanOrEqual(12);

  const initialComposerHeight = await composer.evaluate(
    (el) => el.getBoundingClientRect().height,
  );
  const initialThreadHeight = await thread.evaluate((el) => el.clientHeight);

  // Fill a tall multi-line prompt so the composer grows and .thread shrinks.
  const multiLinePrompt = Array.from(
    { length: 10 },
    (_, i) => `Multi-line prompt row ${i + 1} with extra detail`,
  ).join("\n");
  await composer.fill(multiLinePrompt);

  await expect
    .poll(() => composer.evaluate((el) => el.getBoundingClientRect().height))
    .toBeGreaterThan(initialComposerHeight + 60);
  const grownComposerHeight = await composer.evaluate(
    (el) => el.getBoundingClientRect().height,
  );
  const shrunkThreadHeight = await thread.evaluate((el) => el.clientHeight);
  expect(shrunkThreadHeight).toBeLessThan(initialThreadHeight - 40);

  // Submit with Enter: composer clears and shrinks while the new turn appends.
  await composer.press("Enter");

  const sentTurn = page.locator('[data-turn="a-sent"]');
  await expect(sentTurn).toBeVisible();
  expect(sentText).toContain("Multi-line prompt row 10");

  // Composer shrunk back down and .thread grew back.
  await expect
    .poll(() => composer.evaluate((el) => el.getBoundingClientRect().height))
    .toBeLessThan(grownComposerHeight - 50);
  await expect
    .poll(() => thread.evaluate((el) => el.clientHeight))
    .toBeGreaterThan(shrunkThreadHeight + 40);

  // Transcript must remain pinned to the very bottom with the sent prompt fully in view.
  await expect.poll(bottomGap).toBeLessThanOrEqual(4);
  await expect(page.locator("[data-jump-latest]")).toHaveCount(0);

  const visibility = await thread.evaluate((el) => {
    const turn = el.querySelector<HTMLElement>('[data-turn="a-sent"]');
    if (!turn) return null;
    const threadRect = el.getBoundingClientRect();
    const turnRect = turn.getBoundingClientRect();
    return {
      turnTop: turnRect.top,
      turnBottom: turnRect.bottom,
      threadTop: threadRect.top,
      threadBottom: threadRect.bottom,
    };
  });
  expect(visibility).not.toBeNull();
  expect(visibility!.turnTop).toBeGreaterThanOrEqual(visibility!.threadTop - 2);
  expect(visibility!.turnBottom).toBeLessThanOrEqual(
    visibility!.threadBottom + 2,
  );

  // Follow must still be active when the assistant reply streams in.
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:alpha",
    fyi_updates: [],
    queued_inputs: [],
    turn: makeTurn("a-sent", sentText, makeLongParagraphs("Reply", 6)),
  });
  await expect(sentTurn.locator(".markdown")).toContainText("Reply paragraph 6");
  await expect.poll(bottomGap).toBeLessThanOrEqual(4);
  await expect(page.locator("[data-jump-latest]")).toHaveCount(0);
});

test("non-user scrollTop clamps and layout changes never unpin follow; explicit user actions unpin and re-pin cleanly", async ({
  page,
}) => {
  const fullTurns = [
    makeTurn("a-1", "Alpha turn 1", makeLongParagraphs("A1", 10)),
    makeTurn("a-2", "Alpha turn 2", makeLongParagraphs("A2", 10)),
    makeTurn("a-3", "Alpha turn 3", makeLongParagraphs("A3", 10)),
    makeTurn("a-4", "Alpha turn 4", makeLongParagraphs("A4", 10)),
  ];
  const betaTurns = [
    makeTurn("b-1", "Beta turn 1", "Short beta transcript."),
  ];

  const mock = await setupTwoSessionMock(page, {
    getSessionATurns: () => fullTurns,
    sessionBTurns: betaTurns,
  });

  await page.setViewportSize({ width: 1100, height: 680 });
  await page.goto("/?pt_token=test");

  const thread = page.locator('[data-pane="chat"] .thread');
  const jumpPill = page.locator("[data-jump-latest]");
  await expect(page.locator('[data-turn="a-4"]')).toBeVisible();

  const bottomGap = () =>
    thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(bottomGap).toBeLessThanOrEqual(4);

  // 1. Synthetic scrollTop clamp / layout shift without user input must NOT unpin follow.
  await thread.evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollTop - 220);
    el.dispatchEvent(new Event("scroll"));
  });
  await expect(jumpPill).toHaveCount(0);

  // Appending content immediately re-pins to bottom because follow stayed true.
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:alpha",
    fyi_updates: [],
    queued_inputs: [],
    turn: makeTurn("a-5", "Alpha turn 5", makeLongParagraphs("A5", 4)),
  });
  await expect(page.locator('[data-turn="a-5"]')).toBeVisible();
  await expect.poll(bottomGap).toBeLessThanOrEqual(4);
  await expect(jumpPill).toHaveCount(0);

  // 2. Explicit upward wheel unpins follow; downward wheel back to bottom re-pins follow.
  await thread.hover();
  await page.mouse.wheel(0, -400);
  await expect(jumpPill).toBeVisible();
  await page.mouse.wheel(0, 600);
  await expect.poll(bottomGap).toBeLessThanOrEqual(4);
  await expect(jumpPill).toHaveCount(0);

  // 3. Explicit upward keyboard scroll key (Home) unpins follow; Jump to latest re-pins.
  await thread.click({ position: { x: 40, y: 40 } });
  await page.keyboard.press("Home");
  await expect(jumpPill).toBeVisible();
  await jumpPill.click();
  await expect.poll(bottomGap).toBeLessThanOrEqual(4);
  await expect(jumpPill).toHaveCount(0);

  // 4. Explicit left-side minimap bar click unpins follow; Jump to latest re-pins.
  await page.locator(".minimap button").first().click();
  await expect(jumpPill).toBeVisible();
  await jumpPill.click();
  await expect.poll(bottomGap).toBeLessThanOrEqual(4);
  await expect(jumpPill).toHaveCount(0);

  // 5. Explicit in-transcript Cmd+F match jump unpins follow.
  await page.locator('[data-pane="chat"]').click({ position: { x: 14, y: 14 } });
  await page.keyboard.press("Meta+KeyF");
  await page.locator("[data-find-input]").fill("A1 paragraph 1:");
  await expect(page.locator("[data-find-count]")).toHaveText("1 / 1");
  await expect(jumpPill).toBeVisible();
});

test("downward touch fling with momentum past 350ms resumes follow at bottom and stays pinned on streamed updates", async ({
  page,
}) => {
  const fullTurns = [
    makeTurn("a-1", "Alpha turn 1", makeLongParagraphs("A1", 12)),
    makeTurn("a-2", "Alpha turn 2", makeLongParagraphs("A2", 12)),
    makeTurn("a-3", "Alpha turn 3", makeLongParagraphs("A3", 12)),
    makeTurn("a-4", "Alpha turn 4", makeLongParagraphs("A4", 12)),
  ];
  const betaTurns = [
    makeTurn("b-1", "Beta turn 1", "Short beta transcript."),
  ];

  const mock = await setupTwoSessionMock(page, {
    getSessionATurns: () => fullTurns,
    sessionBTurns: betaTurns,
  });

  await page.setViewportSize({ width: 1100, height: 680 });
  await page.goto("/?pt_token=test");

  const thread = page.locator('[data-pane="chat"] .thread');
  const jumpPill = page.locator("[data-jump-latest]");
  await expect(page.locator('[data-turn="a-4"]')).toBeVisible();

  const bottomGap = () =>
    thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(bottomGap).toBeLessThanOrEqual(4);

  // Scroll several screens up so we are far from the bottom and unpinned.
  await thread.click({ position: { x: 40, y: 40 } });
  await page.keyboard.press("Home");
  await expect
    .poll(() => thread.evaluate((el) => el.scrollTop))
    .toBeLessThanOrEqual(4);
  await expect(jumpPill).toBeVisible();
  const startGap = await bottomGap();
  expect(startGap).toBeGreaterThan(1000);

  // Flick downward with touch and release while still well above the bottom (>24px away).
  await thread.evaluate((el) => {
    const dispatchTouch = (type: string, y?: number) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "touches", {
        value: y === undefined ? [] : [{ clientY: y }],
      });
      el.dispatchEvent(ev);
    };
    dispatchTouch("touchstart", 420);
    dispatchTouch("touchmove", 340);
    dispatchTouch("touchend");
  });

  // Still well away from the bottom right after release.
  expect(await bottomGap()).toBeGreaterThan(1000);

  // Simulate native momentum scrolling continuing past the initial 350ms timer
  // with no further touch events by driving a continuous smooth scroll (>450ms total)
  // that reaches the bottom after 350ms has elapsed.
  const flingStart = Date.now();
  const maxScroll = await thread.evaluate(
    (el) => el.scrollHeight - el.clientHeight,
  );
  const checkpoints = [0.2, 0.4, 0.6, 0.8, 1.0];
  for (let i = 0; i < checkpoints.length; i++) {
    const target = Math.round(maxScroll * checkpoints[i]);
    await thread.evaluate((el, top) => {
      el.scrollTo({ top, behavior: "smooth" });
    }, target);
    if (i < checkpoints.length - 1) {
      await page.waitForTimeout(110);
    }
  }

  await expect.poll(bottomGap).toBeLessThanOrEqual(4);
  expect(Date.now() - flingStart).toBeGreaterThan(350);
  await expect(jumpPill).toHaveCount(0);

  // Wait for momentum scrollend / inactivity cleanup before testing post-fling stability.
  await page.waitForTimeout(100);
  await thread.evaluate((el) => {
    el.dispatchEvent(new Event("scrollend"));
  });

  // Subsequent streamed/appended content must stay pinned at the bottom because
  // follow resumed when momentum reached the bottom.
  mock.emit({
    type: "session_turn_delta",
    session_key: "local:alpha",
    fyi_updates: [],
    queued_inputs: [],
    turn: makeTurn("a-5", "Alpha turn 5", makeLongParagraphs("A5", 8)),
  });
  await expect(page.locator('[data-turn="a-5"]')).toBeVisible();
  await expect.poll(bottomGap).toBeLessThanOrEqual(4);
  await expect(jumpPill).toHaveCount(0);

  // After scrollend cleared user scroll intent, a non-user scrollTop shift must not unpin follow.
  await thread.evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollTop - 200);
    el.dispatchEvent(new Event("scroll"));
  });
  await expect(jumpPill).toHaveCount(0);

  mock.emit({
    type: "session_turn_delta",
    session_key: "local:alpha",
    fyi_updates: [],
    queued_inputs: [],
    turn: makeTurn("a-6", "Alpha turn 6", makeLongParagraphs("A6", 4)),
  });
  await expect(page.locator('[data-turn="a-6"]')).toBeVisible();
  await expect.poll(bottomGap).toBeLessThanOrEqual(4);
  await expect(jumpPill).toHaveCount(0);
});

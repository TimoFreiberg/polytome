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

  // Scroll partway up in Session Alpha and verify we are unpinned.
  const targetTop = 760;
  await thread.evaluate((el, top) => {
    el.scrollTop = top;
    el.dispatchEvent(new Event("scroll"));
  }, targetTop);
  await expect(page.locator("[data-jump-latest]")).toBeVisible();
  const savedTop = await thread.evaluate((el) => el.scrollTop);
  expect(Math.abs(savedTop - targetTop)).toBeLessThanOrEqual(4);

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

  // Scroll partway up in Session Alpha so a-1 is above the viewport and a-2/a-3 are in view.
  const targetTop = 760;
  await thread.evaluate((el, top) => {
    el.scrollTop = top;
    el.dispatchEvent(new Event("scroll"));
  }, targetTop);
  await expect(page.locator("[data-jump-latest]")).toBeVisible();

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

import { test, expect, type Page } from "@playwright/test";

function makeActiveSession() {
  return {
    session_key: "local:sess-1",
    host_id: "local",
    session_id: "sess-1",
    title: "Composer Polish",
    project_path: "/tmp/polytome",
    project_name: "polytome",
    lifecycle: "live",
    activity: "idle",
    active_model: "anthropic/claude-4",
    active_facet: "execute",
    updated_at: "2026-12-19T00:00:00Z",
    unread: false,
    pinned: false,
    pending_interrogatives: 0,
    warm_cache: {
      state: "warm",
      expires_at_ms: Date.now() + 180_000,
      model: "anthropic/claude-4",
    },
  };
}

async function setupComposerMock(page: Page) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  let activeModel = "anthropic/claude-4";
  let activeEffort: string | null = "medium";
  let currentGoal: { lifecycle: string; text: string } | null = null;

  const models = [
    {
      locator: "anthropic/claude-4",
      provider: "anthropic",
      family: "claude-4",
      reasoning_efforts: ["low", "medium", "high"],
    },
    {
      locator: "openai/gpt-5.4",
      provider: "openai",
      family: "gpt-5",
      reasoning_efforts: ["low", "medium", "high", "max"],
    },
    {
      locator: "google/gemini-flash",
      provider: "google",
      family: "gemini",
      reasoning_efforts: [],
    },
  ];

  const makeSnapshot = (sessionKey: string) => ({
    session_key: sessionKey,
    daemon_epoch: "epoch-1",
    header: {
      title: "Composer Polish",
      project_cwd: "/tmp/polytome",
      cwd: "/tmp/polytome",
      active_facet: "execute",
      active_model: activeModel,
      reasoning_effort: activeEffort,
      permission_monitor: "standard",
      current_goal: currentGoal,
      context_usage: {
        total_tokens: 36_000,
        limit_tokens: 200_000,
        system_tokens: 12_000,
        conversation_tokens: 24_000,
        output_reserve_tokens: 16_000,
      },
    },
    transcript: Array.from({ length: 12 }, (_, i) => ({
      kind: "turn",
      turn_id: `t-${i}`,
      prompt_id: `p-${i}`,
      user_prompt: { text: `Prompt ${i + 1}` },
      pre_answer_prose: [],
      activity_groups: [],
      final_answer_markdown: `Answer ${i + 1} with enough content to make the transcript scrollable.`,
      completion: { state: "completed_collapsed" },
    })),
    attached: {
      todos: [],
      jobs: [],
      surfaces: [],
      flags: [],
      artifacts: [],
    },
    interrogatives: [],
    queued_inputs: [],
    queue_revision: 0,
    fyi_updates: [],
    catalog: {
      facets: [
        { name: "execute", description: "Execute changes" },
        { name: "plan", description: "Plan before editing" },
      ],
      models,
      mcp_servers: [{ name: "github", enabled: true, status: "connected" }],
      slash_commands: [
        { canonical: "/goal", aliases: [], description: "Set session goal" },
        { canonical: "/feedback", aliases: [], description: "Send feedback" },
      ],
    },
    has_older_history: false,
    oldest_history_token: null,
  });

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    const pushHeader = (sessionKey: string) => {
      ws.send(
        JSON.stringify({
          event: {
            type: "session_header_updated",
            session_key: sessionKey,
            header: makeSnapshot(sessionKey).header,
          },
        }),
      );
    };

    ws.onMessage((raw) => {
      const { req, id } = JSON.parse(String(raw));
      if (!req || typeof req.type !== "string") return;
      rpcCalls.push(req);

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeActiveSession()],
          archived_recent: [],
          slash_commands: [
            { canonical: "/goal", aliases: [], description: "Set session goal" },
          ],
          hosts: [],
          dev_ui_feedback_enabled: true,
        };
      } else if (req.type === "subscribe_session") {
        data = makeSnapshot(String(req.session_key));
      } else if (req.type === "set_model") {
        activeModel = String(req.model);
        activeEffort = (req.reasoning_effort as string | null) ?? null;
        ws.send(JSON.stringify({ id, res: { ok: true, data: { applied: true } } }));
        pushHeader(String(req.session_key));
        return;
      } else if (req.type === "goal_control") {
        if (req.action && typeof req.action === "object" && req.action.kind === "set") {
          currentGoal = { lifecycle: "active", text: String(req.action.text) };
        }
        ws.send(JSON.stringify({ id, res: { ok: true, data: { applied: true } } }));
        pushHeader(String(req.session_key));
        return;
      } else if (req.type === "list_projects") {
        data = {
          projects: [
            {
              host_id: "local",
              path: "/tmp/polytome",
              name: "polytome",
            },
          ],
        };
      } else if (req.type === "get_store" || req.type === "list_store") {
        data = { value: null, items: [] };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  return { rpcCalls };
}

test.describe("FR #15 & FR #16: Unified composer card, model/effort flyout, and 40dvh max-height", () => {
  test("unified composer card layout, removals, /goal slash command, and draft-only project selector", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await setupComposerMock(page);
    await page.goto("/?pt_token=test");

    const compose = page.locator(".compose");
    await expect(compose).toBeVisible();

    // No separate external .foot outside .compose.
    const externalFootCount = await page.evaluate(() => {
      return Array.from(document.querySelectorAll(".foot")).filter(
        (el) => !el.closest(".compose"),
      ).length;
    });
    expect(externalFootCount).toBe(0);

    // All required controls live inside .compose.
    const attachBtn = compose.locator("[data-composer-attach]");
    const facetBtn = compose.locator('[data-popup-trigger="facet"]');
    const modelBtn = compose.locator('[data-popup-trigger="model"]');
    const permBtn = compose.locator('[data-popup-trigger="permissions"]');
    const mcpBtn = compose.locator('[data-popup-trigger="settings"]');
    const cachePill = compose.locator("[data-cache-status]");
    const contextBtn = compose.locator('[data-popup-trigger="context"]');
    const sendBtn = compose.locator("button.compose-send");

    for (const loc of [
      attachBtn,
      facetBtn,
      modelBtn,
      permBtn,
      mcpBtn,
      cachePill,
      contextBtn,
      sendBtn,
    ]) {
      await expect(loc).toBeVisible();
    }

    // Permission mode button is immediately next to Model (in the left group, to the left of MCP/Context/Send).
    const boxes = {
      attach: (await attachBtn.boundingBox())!,
      model: (await modelBtn.boundingBox())!,
      perm: (await permBtn.boundingBox())!,
      mcp: (await mcpBtn.boundingBox())!,
      context: (await contextBtn.boundingBox())!,
      send: (await sendBtn.boundingBox())!,
    };
    expect(boxes.attach.x).toBeLessThan(boxes.model.x);
    expect(boxes.model.x + boxes.model.width).toBeLessThanOrEqual(boxes.perm.x + 2);
    expect(boxes.perm.x - (boxes.model.x + boxes.model.width)).toBeLessThan(24);
    expect(boxes.perm.x + boxes.perm.width).toBeLessThan(boxes.mcp.x);
    expect(boxes.mcp.x).toBeLessThan(boxes.context.x);
    expect(boxes.context.x).toBeLessThan(boxes.send.x);

    // Removed buttons: no Goal button, no Point-and-Comment button, no Feedback-to-Builder button.
    await expect(page.locator('[data-popup-trigger="goal"]')).toHaveCount(0);
    await expect(page.locator("[data-point]")).toHaveCount(0);
    await expect(page.locator("[data-gui-feedback]")).toHaveCount(0);

    // /goal slash command still opens the goal management popup.
    const editor = page.locator("[data-composer]");
    await editor.fill("/goal");
    await editor.press("Enter");
    await expect(page.locator('[data-session-popup="goal"]')).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-session-popup="goal"]')).toHaveCount(0);

    // Project selector is absent on an active session.
    await expect(page.locator("[data-composer-project]")).toHaveCount(0);

    // Open a new-session draft (Alt+N): project selector renders ABOVE .compose!
    await editor.click();
    await page.keyboard.press("Alt+KeyN");
    const projectBtn = page.locator("[data-composer-project]");
    await expect(projectBtn).toBeVisible();
    const projectBox = (await projectBtn.boundingBox())!;
    const composeBox = (await compose.boundingBox())!;
    expect(projectBox.y + projectBox.height).toBeLessThanOrEqual(composeBox.y + 2);
  });

  test("model picker opens Thinking effort flyout submenu and selects model + effort", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    const { rpcCalls } = await setupComposerMock(page);
    await page.goto("/?pt_token=test");

    const modelBtn = page.locator('[data-popup-trigger="model"]');
    await expect(modelBtn).toContainText("anthropic/claude-4");
    await expect(modelBtn).toContainText("medium");

    await modelBtn.click();
    const modelPop = page.locator('[data-session-popup="model"]');
    await expect(modelPop).toBeVisible();

    // Active model's Thinking effort flyout opens with active checkmark on "medium".
    const flyout = page.locator("[data-effort-flyout]");
    await expect(flyout).toBeVisible();
    await expect(flyout).toContainText("Thinking effort");
    await expect(flyout.locator('[aria-checked="true"]')).toHaveText("medium");

    // Hovering openai/gpt-5.4 updates the flyout to gpt-5.4's effort levels (including "max").
    await modelPop.locator(".pop-item", { hasText: "openai/gpt-5.4" }).hover();
    await expect(flyout).toHaveAttribute("data-effort-model", "openai/gpt-5.4");
    await expect(flyout.locator('[data-effort-option="max"]')).toBeVisible();

    // Clicking "high" in the flyout sends set_model with openai/gpt-5.4 + high and closes the picker.
    await flyout.locator('[data-effort-option="high"]').click();
    await expect(modelPop).toHaveCount(0);

    const setModelCall = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(setModelCall?.model).toBe("openai/gpt-5.4");
    expect(setModelCall?.reasoning_effort).toBe("high");
    await expect(modelBtn).toContainText("openai/gpt-5.4");
    await expect(modelBtn).toContainText("high");
  });

  test("FR #16: multi-line composer grows past 200px up to ~40dvh while transcript stays scrollable", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await setupComposerMock(page);
    await page.goto("/?pt_token=test");

    const editor = page.locator("[data-composer]");
    const manyLines = Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of a long prompt`).join(
      "\n",
    );
    await editor.fill(manyLines);

    const metrics = await page.evaluate(() => {
      const ed = document.querySelector<HTMLElement>("[data-composer]")!;
      const thread = document.querySelector<HTMLElement>(".thread.scroll")!;
      return {
        editorHeight: ed.getBoundingClientRect().height,
        editorScrollHeight: ed.scrollHeight,
        viewportHeight: window.innerHeight,
        threadClientHeight: thread.clientHeight,
        threadScrollHeight: thread.scrollHeight,
      };
    });

    // At 900px viewport height, 40dvh = 360px. Must grow well past old 200px cap up to ~360px.
    expect(metrics.editorHeight).toBeGreaterThan(260);
    expect(metrics.editorHeight).toBeLessThanOrEqual(metrics.viewportHeight * 0.4 + 4);
    expect(metrics.editorScrollHeight).toBeGreaterThan(metrics.editorHeight);

    // Transcript above remains visible and scrollable.
    expect(metrics.threadClientHeight).toBeGreaterThan(200);
    expect(metrics.threadScrollHeight).toBeGreaterThan(metrics.threadClientHeight);
  });

  test("floating composer with empty editor does not clip model popup or effort flyout", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await setupComposerMock(page);
    await page.goto("/?pt_token=test");

    // Enter full workbench layout (hidden -> split -> full) and open floating composer with an empty editor.
    const cycleBtn = page.locator("[data-layout-cycle]");
    await cycleBtn.click();
    await cycleBtn.click();
    await expect(page.locator("[data-workbench]")).toHaveAttribute(
      "data-workbench-layout",
      "full",
    );
    await page.locator("[data-floating-composer-toggle]").click();

    const floating = page.locator('[data-floating-composer="true"]');
    await expect(floating).toBeVisible();
    await expect(floating.locator("[data-composer]")).toHaveText("");

    // Open the model popup from the embedded compose bar inside the floating composer.
    await floating.locator('[data-popup-trigger="model"]').click();
    const modelPop = floating.locator('[data-session-popup="model"]');
    const flyout = page.locator("[data-effort-flyout]");
    await expect(modelPop).toBeVisible();
    await expect(flyout).toBeVisible();

    const geom = await page.evaluate(() => {
      const fl = document.querySelector<HTMLElement>(
        '[data-floating-composer="true"]',
      )!;
      const pop = fl.querySelector<HTMLElement>(
        '[data-session-popup="model"]',
      )!;
      const fo = document.querySelector<HTMLElement>("[data-effort-flyout]")!;
      const flRect = fl.getBoundingClientRect();
      const popRect = pop.getBoundingClientRect();
      const foRect = fo.getBoundingClientRect();
      const topProbe = document.elementFromPoint(
        popRect.left + popRect.width / 2,
        popRect.top + 12,
      );
      return {
        floatingOverflow: getComputedStyle(fl).overflow,
        flTop: flRect.top,
        popTop: popRect.top,
        popHeight: popRect.height,
        foTop: foRect.top,
        foHeight: foRect.height,
        topProbeInsidePopup: !!topProbe && pop.contains(topProbe),
      };
    });

    expect(geom.floatingOverflow).toBe("visible");
    // Popup extends above the compact floating composer and is actually hit-testable (not clipped).
    expect(geom.popTop).toBeLessThan(geom.flTop);
    expect(geom.popHeight).toBeGreaterThan(100);
    expect(geom.foHeight).toBeGreaterThan(60);
    expect(geom.topProbeInsidePopup).toBe(true);
  });

  test("floating composer with 30-line prompt keeps Send button visible inside panel bounds", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await setupComposerMock(page);
    await page.goto("/?pt_token=test");

    const cycleBtn = page.locator("[data-layout-cycle]");
    await cycleBtn.click();
    await cycleBtn.click();
    await expect(page.locator("[data-workbench]")).toHaveAttribute(
      "data-workbench-layout",
      "full",
    );
    await page.locator("[data-floating-composer-toggle]").click();

    const floating = page.locator('[data-floating-composer="true"]');
    await expect(floating).toBeVisible();

    const editor = floating.locator("[data-composer]");
    const manyLines = Array.from(
      { length: 30 },
      (_, i) => `Floating line ${i + 1} of a long prompt`,
    ).join("\n");
    await editor.fill(manyLines);

    const sendBtn = floating.locator("button.compose-send");
    await expect(sendBtn).toBeVisible();

    const metrics = await page.evaluate(() => {
      const fl = document.querySelector<HTMLElement>(
        '[data-floating-composer="true"]',
      )!;
      const ed = fl.querySelector<HTMLElement>("[data-composer]")!;
      const bar = fl.querySelector<HTMLElement>(".foot.compose-bar")!;
      const send = fl.querySelector<HTMLElement>("button.compose-send")!;
      const flRect = fl.getBoundingClientRect();
      const barRect = bar.getBoundingClientRect();
      const sendRect = send.getBoundingClientRect();
      return {
        flTop: flRect.top,
        flBottom: flRect.bottom,
        barBottom: barRect.bottom,
        sendTop: sendRect.top,
        sendBottom: sendRect.bottom,
        edClientHeight: ed.clientHeight,
        edScrollHeight: ed.scrollHeight,
      };
    });

    // Editor scrolls internally while toolbar and Send button stay inside the floating panel bounds.
    expect(metrics.edScrollHeight).toBeGreaterThan(metrics.edClientHeight);
    expect(metrics.sendTop).toBeGreaterThanOrEqual(metrics.flTop);
    expect(metrics.sendBottom).toBeLessThanOrEqual(metrics.flBottom + 1);
    expect(metrics.barBottom).toBeLessThanOrEqual(metrics.flBottom + 1);
  });

  test("keyboard ArrowRight -> Tab -> Enter selects the focused effort option and narrow viewport clamps flyout", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    const { rpcCalls } = await setupComposerMock(page);
    await page.goto("/?pt_token=test");

    const modelBtn = page.locator('[data-popup-trigger="model"]');
    await modelBtn.click();
    const modelPop = page.locator('[data-session-popup="model"]');
    const flyout = page.locator("[data-effort-flyout]");
    await expect(modelPop).toBeVisible();
    await expect(flyout).toBeVisible();

    // Active model is anthropic/claude-4 with effort "medium".
    // ArrowRight focuses "medium", Tab advances focus to "high", Enter submits "high".
    await page.keyboard.press("ArrowRight");
    await expect(flyout.locator('[data-effort-option="medium"]')).toBeFocused();

    await page.keyboard.press("Tab");
    await expect(flyout.locator('[data-effort-option="high"]')).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(modelPop).toHaveCount(0);

    const setModelCall = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(setModelCall?.model).toBe("anthropic/claude-4");
    expect(setModelCall?.reasoning_effort).toBe("high");
    await expect(modelBtn).toContainText("high");

    // Narrow 500px viewport: collapse left sidebar so main pane is 500px wide, then open model popup.
    // Effort flyout must clamp horizontally inside [8, innerWidth - 8].
    await page.getByRole("button", { name: "Hide sidebar" }).click();
    await page.setViewportSize({ width: 500, height: 700 });
    await modelBtn.click();
    await expect(modelPop).toBeVisible();
    await expect(flyout).toBeVisible();

    const narrowBox = await flyout.boundingBox();
    expect(narrowBox).not.toBeNull();
    expect(narrowBox!.x).toBeGreaterThanOrEqual(7);
    expect(narrowBox!.x + narrowBox!.width).toBeLessThanOrEqual(500 - 7);
  });

  test("effort flyout repositions live on viewport resize near all edges and cleans up listeners on close", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.addInitScript(() => {
      let activeResizeListeners = 0;
      const origAdd = window.addEventListener.bind(window);
      const origRemove = window.removeEventListener.bind(window);
      const tracked = new Set<EventListenerOrEventListenerObject>();
      window.addEventListener = function (
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
      ) {
        if (type === "resize" && listener && !tracked.has(listener)) {
          tracked.add(listener);
          activeResizeListeners += 1;
        }
        return origAdd(type, listener as EventListenerOrEventListenerObject, options);
      } as typeof window.addEventListener;
      window.removeEventListener = function (
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | EventListenerOptions,
      ) {
        if (type === "resize" && listener && tracked.has(listener)) {
          tracked.delete(listener);
          activeResizeListeners -= 1;
        }
        return origRemove(type, listener as EventListenerOrEventListenerObject, options);
      } as typeof window.removeEventListener;
      (window as unknown as { __resizeListenerCount: () => number }).__resizeListenerCount =
        () => activeResizeListeners;
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await setupComposerMock(page);
    await page.goto("/?pt_token=test");
    await page.getByRole("button", { name: "Hide sidebar" }).click();

    const beforeCount = await page.evaluate(() =>
      (window as unknown as { __resizeListenerCount: () => number }).__resizeListenerCount(),
    );

    const modelBtn = page.locator('[data-popup-trigger="model"]');
    const modelPop = page.locator('[data-session-popup="model"]');
    const flyout = page.locator("[data-effort-flyout]");

    await modelBtn.click();
    await expect(modelPop).toBeVisible();
    await expect(flyout).toBeVisible();
    await expect(flyout).toHaveAttribute("data-side", "right");

    const openCount = await page.evaluate(() =>
      (window as unknown as { __resizeListenerCount: () => number }).__resizeListenerCount(),
    );
    expect(openCount).toBeGreaterThan(beforeCount);

    // Shrink width while open -> flyout clamps horizontally within [7, 460 - 7].
    await page.setViewportSize({ width: 460, height: 800 });
    await expect
      .poll(async () => {
        const box = await flyout.boundingBox();
        return box ? box.x >= 7 && box.x + box.width <= 460 - 7 : false;
      })
      .toBe(true);

    // Shrink height while open -> flyout clamps vertically within viewport.
    await page.setViewportSize({ width: 460, height: 340 });
    await expect
      .poll(async () => {
        const box = await flyout.boundingBox();
        return box ? box.y >= 7 && box.y + box.height <= 340 - 6 : false;
      })
      .toBe(true);

    // Expand back -> flyout restores to right side without reopening.
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(flyout).toHaveAttribute("data-side", "right");

    // Close during resize: close popup inside a resize burst, verify zero errors and listener cleanup.
    await page.evaluate(() => {
      window.dispatchEvent(new Event("resize"));
      document.querySelector<HTMLButtonElement>('[data-session-popup="model"] button[title="Close"]')?.click();
      window.dispatchEvent(new Event("resize"));
    });
    await expect(modelPop).toHaveCount(0);
    await expect(flyout).toHaveCount(0);

    const afterCloseCount = await page.evaluate(() =>
      (window as unknown as { __resizeListenerCount: () => number }).__resizeListenerCount(),
    );
    expect(afterCloseCount).toBe(beforeCount);
  });

  test("effort flyout stays above open sidebar and clickable after shrinking from 1340x870 to 760x520", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1340, height: 870 });
    const { rpcCalls } = await setupComposerMock(page);
    await page.goto("/?pt_token=test");

    // Keep the left sidebar open.
    await expect(page.getByRole("button", { name: "Hide sidebar" })).toBeVisible();

    const modelBtn = page.locator('[data-popup-trigger="model"]');
    const modelPop = page.locator('[data-session-popup="model"]');
    const flyout = page.locator("[data-effort-flyout]");

    await modelBtn.click();
    await expect(modelPop).toBeVisible();
    await expect(flyout).toBeVisible();

    const checkFlyoutThemeStyles = async () => {
      return await page.evaluate(() => {
        const pop = document.querySelector<HTMLElement>(
          '[data-session-popup="model"]',
        );
        const fo = document.querySelector<HTMLElement>("[data-effort-flyout]");
        if (!pop || !fo) return { ok: false, reason: "missing" };
        const popStyle = getComputedStyle(pop);
        const foStyle = getComputedStyle(fo);
        const inShell = !!fo.closest(".shell");
        const bgOpaque =
          foStyle.backgroundColor !== "rgba(0, 0, 0, 0)" &&
          foStyle.backgroundColor !== "transparent" &&
          foStyle.backgroundColor === popStyle.backgroundColor;
        const hasShadow =
          foStyle.boxShadow !== "none" && foStyle.boxShadow.length > 0;
        const hasBorder =
          parseFloat(foStyle.borderTopWidth) > 0 &&
          foStyle.borderTopStyle !== "none";
        const colorMatches = foStyle.color === popStyle.color;
        return {
          ok: inShell && bgOpaque && hasShadow && hasBorder && colorMatches,
          inShell,
          bgOpaque,
          hasShadow,
          hasBorder,
          colorMatches,
          foBg: foStyle.backgroundColor,
          popBg: popStyle.backgroundColor,
          foColor: foStyle.color,
          popColor: popStyle.color,
          foShadow: foStyle.boxShadow,
        };
      });
    };

    // Verify theme styling at wide viewport (1340x870).
    const wideStyles = await checkFlyoutThemeStyles();
    expect(wideStyles.ok, JSON.stringify(wideStyles)).toBe(true);

    // Shrink viewport while sidebar and model popup + effort flyout remain open.
    await page.setViewportSize({ width: 760, height: 520 });

    await expect
      .poll(async () => {
        return await page.evaluate(() => {
          const fo = document.querySelector<HTMLElement>("[data-effort-flyout]");
          if (!fo) return { ok: false, reason: "missing" };
          const opts = Array.from(
            fo.querySelectorAll<HTMLButtonElement>("[data-effort-option]"),
          );
          if (opts.length === 0) return { ok: false, reason: "no-options" };
          const foRect = fo.getBoundingClientRect();
          if (
            foRect.left < 7 ||
            foRect.top < 7 ||
            foRect.right > 760 - 7 ||
            foRect.bottom > 520 - 7
          ) {
            return { ok: false, reason: "out-of-bounds", foRect };
          }
          for (const opt of opts) {
            const r = opt.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            if (!hit || !opt.contains(hit)) {
              return {
                ok: false,
                reason: "obscured",
                option: opt.dataset.effortOption,
                hitTag: hit?.tagName ?? null,
                hitClass: hit?.className ?? null,
              };
            }
          }
          return { ok: true, count: opts.length };
        });
      })
      .toEqual({ ok: true, count: 4 });

    // Verify theme styling remains opaque and themed after resize to 760x520.
    const narrowStyles = await checkFlyoutThemeStyles();
    expect(narrowStyles.ok, JSON.stringify(narrowStyles)).toBe(true);

    // Clicking an effort option in the portaled flyout must select it cleanly (not dismiss as outside click).
    await flyout.locator('[data-effort-option="high"]').click();
    await expect(modelPop).toHaveCount(0);
    await expect(flyout).toHaveCount(0);

    const setModelCall = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(setModelCall?.model).toBe("anthropic/claude-4");
    expect(setModelCall?.reasoning_effort).toBe("high");
    await expect(modelBtn).toContainText("high");
  });
});

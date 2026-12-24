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
            { canonical: "/feedback", aliases: [], description: "Send feedback" },
          ],
          hosts: [],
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

    // All required controls live inside .compose (no bulky Session & MCP pill).
    const attachBtn = compose.locator("[data-composer-attach]");
    const facetBtn = compose.locator('[data-popup-trigger="facet"]');
    const modelBtn = compose.locator('[data-popup-trigger="model"]');
    const permBtn = compose.locator('[data-popup-trigger="permissions"]');
    const cachePill = compose.locator("[data-cache-status]");
    const contextBtn = compose.locator('[data-popup-trigger="context"]');
    const sendBtn = compose.locator("button.compose-send");

    await expect(compose.locator('[data-popup-trigger="settings"]')).toHaveCount(0);

    for (const loc of [
      attachBtn,
      facetBtn,
      modelBtn,
      permBtn,
      cachePill,
      contextBtn,
      sendBtn,
    ]) {
      await expect(loc).toBeVisible();
    }

    // Permission mode button is immediately next to Model (in the left group, to the left of Context/Send).
    const boxes = {
      attach: (await attachBtn.boundingBox())!,
      model: (await modelBtn.boundingBox())!,
      perm: (await permBtn.boundingBox())!,
      context: (await contextBtn.boundingBox())!,
      send: (await sendBtn.boundingBox())!,
    };
    expect(boxes.attach.x).toBeLessThan(boxes.model.x);
    expect(boxes.model.x + boxes.model.width).toBeLessThanOrEqual(boxes.perm.x + 2);
    expect(boxes.perm.x - (boxes.model.x + boxes.model.width)).toBeLessThan(24);
    expect(boxes.perm.x + boxes.perm.width).toBeLessThan(boxes.context.x);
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

    // Open a new-session draft (Cmd+N): project selector renders ABOVE .compose!
    await editor.click();
    await page.keyboard.press("Meta+KeyN");
    const projectBtn = page.locator("[data-composer-project]");
    await expect(projectBtn).toBeVisible();
    const projectBox = (await projectBtn.boundingBox())!;
    const composeBox = (await compose.boundingBox())!;
    expect(projectBox.y + projectBox.height).toBeLessThanOrEqual(composeBox.y + 2);
  });

  test("model picker shows inline Thinking effort pills without legacy flyout and selects model + effort", async ({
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

    // Legacy portal side-flyout is completely gone.
    await expect(page.locator("[data-effort-flyout]")).toHaveCount(0);

    // Inline Thinking effort pills render inside the Model popover with active "medium".
    const effortSection = modelPop.locator("[data-effort-section]");
    await expect(effortSection).toBeVisible();
    await expect(effortSection).toContainText("Thinking effort");
    await expect(effortSection.locator('[aria-checked="true"]')).toHaveText("medium");

    // Hovering openai/gpt-5.4 updates the inline effort pills to gpt-5.4's effort levels (including "max").
    await modelPop.locator(".pop-item", { hasText: "openai/gpt-5.4" }).hover();
    await expect(effortSection).toHaveAttribute("data-effort-model", "openai/gpt-5.4");
    await expect(effortSection.locator('[data-effort-option="max"]')).toBeVisible();

    // Hovering a model with no reasoning efforts hides the inline effort section.
    await modelPop.locator(".pop-item", { hasText: "google/gemini-flash" }).hover();
    await expect(effortSection).toHaveCount(0);

    // Hovering back to openai/gpt-5.4 and clicking "high" sends set_model with openai/gpt-5.4 + high.
    await modelPop.locator(".pop-item", { hasText: "openai/gpt-5.4" }).hover();
    await effortSection.locator('[data-effort-option="high"]').click();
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

  test("floating composer with empty editor does not clip model popup or inline effort pills", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await setupComposerMock(page);
    await page.goto("/?pt_token=test");

    // Enter full workbench layout (hidden -> split -> full) and open floating composer with an empty editor.
    await page.locator("[data-toggle-drawer]").click();
    await page.locator("[data-right-sidebar-zoom]").click();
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
    const modelPop = page.locator('[data-session-popup="model"]');
    const effortSection = modelPop.locator("[data-effort-section]");
    await expect(modelPop).toBeVisible();
    await expect(effortSection).toBeVisible();
    await expect(page.locator("[data-effort-flyout]")).toHaveCount(0);

    const geom = await page.evaluate(() => {
      const fl = document.querySelector<HTMLElement>(
        '[data-floating-composer="true"]',
      )!;
      const pop = document.querySelector<HTMLElement>(
        '[data-session-popup="model"]',
      )!;
      const eff = pop.querySelector<HTMLElement>("[data-effort-section]")!;
      const flRect = fl.getBoundingClientRect();
      const popRect = pop.getBoundingClientRect();
      const effRect = eff.getBoundingClientRect();
      const topProbe = document.elementFromPoint(
        popRect.left + popRect.width / 2,
        popRect.top + 12,
      );
      return {
        floatingOverflow: getComputedStyle(fl).overflow,
        flTop: flRect.top,
        popTop: popRect.top,
        popHeight: popRect.height,
        effHeight: effRect.height,
        topProbeInsidePopup: !!topProbe && pop.contains(topProbe),
      };
    });

    expect(geom.floatingOverflow).toBe("visible");
    // Popup extends above the compact floating composer and is actually hit-testable (not clipped).
    expect(geom.popTop).toBeLessThan(geom.flTop);
    expect(geom.popHeight).toBeGreaterThan(100);
    expect(geom.effHeight).toBeGreaterThan(36);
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

    await page.locator("[data-toggle-drawer]").click();
    await page.locator("[data-right-sidebar-zoom]").click();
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

  test("keyboard ArrowRight -> ArrowRight -> Enter selects the focused inline effort pill and compose-bar stays single-row in narrow panes", async ({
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
    const effortSection = modelPop.locator("[data-effort-section]");
    await expect(modelPop).toBeVisible();
    await expect(effortSection).toBeVisible();

    // Active model is anthropic/claude-4 with effort "medium".
    // ArrowRight focuses "medium", ArrowRight advances focus to "high", Enter submits "high".
    await page.keyboard.press("ArrowRight");
    await expect(effortSection.locator('[data-effort-option="medium"]')).toBeFocused();

    await page.keyboard.press("ArrowRight");
    await expect(effortSection.locator('[data-effort-option="high"]')).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(modelPop).toHaveCount(0);

    const setModelCall = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(setModelCall?.model).toBe("anthropic/claude-4");
    expect(setModelCall?.reasoning_effort).toBe("high");
    await expect(modelBtn).toContainText("high");

    // Narrow 420px viewport (split-pane width): compose-bar stays strictly single-row via @container queries.
    await page.getByRole("button", { name: "Hide sidebar" }).click();
    await page.setViewportSize({ width: 420, height: 700 });

    const barMetrics = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>(".foot.compose-bar")!;
      const attach = bar.querySelector<HTMLElement>("[data-composer-attach]")!;
      const send = bar.querySelector<HTMLElement>("button.compose-send")!;
      const barRect = bar.getBoundingClientRect();
      const attachRect = attach.getBoundingClientRect();
      const sendRect = send.getBoundingClientRect();
      return {
        barHeight: barRect.height,
        attachY: attachRect.top + attachRect.height / 2,
        sendY: sendRect.top + sendRect.height / 2,
      };
    });
    expect(barMetrics.barHeight).toBeLessThanOrEqual(44);
    expect(Math.abs(barMetrics.attachY - barMetrics.sendY)).toBeLessThanOrEqual(4);

    // Inline effort pills remain fully inside the model popover at narrow width.
    await modelBtn.click();
    await expect(modelPop).toBeVisible();
    await expect(effortSection).toBeVisible();
    const popBox = (await modelPop.boundingBox())!;
    const effBox = (await effortSection.boundingBox())!;
    expect(effBox.x).toBeGreaterThanOrEqual(popBox.x);
    expect(effBox.x + effBox.width).toBeLessThanOrEqual(popBox.x + popBox.width + 1);
  });

  test("effort pills render directly beneath the targeted model row so moving pointer straight down never switches models, cache-pill is non-interactive, and MCP rows show status dots", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    const { rpcCalls } = await setupComposerMock(page);
    await page.goto("/?pt_token=test");

    // Cache pill is non-interactive (does not share interactive .foot-pill class).
    const cachePill = page.locator("[data-cache-status]");
    await expect(cachePill).toBeVisible();
    await expect(cachePill).not.toHaveClass(/foot-pill/);
    await expect(cachePill).toHaveClass(/cache-pill/);

    // MCP server rows render status dots inside the Session Info right-sidebar tab.
    await page.locator("[data-session-title-actions]").click();
    await page.locator("[data-ctx-session-info]").click();
    const infoPane = page.locator("[data-session-info-pane]");
    await expect(infoPane).toBeVisible();
    const mcpDot = infoPane.locator(".mcp-item .mcp-status-dot").first();
    await expect(mcpDot).toBeVisible();
    await page.locator('[data-tab-close="session_info"]').click();

    // Open model popup: anthropic/claude-4 is first row, openai/gpt-5.4 is second row.
    await page.locator('[data-popup-trigger="model"]').click();
    const modelPop = page.locator('[data-session-popup="model"]');
    await expect(modelPop).toBeVisible();

    const firstRow = modelPop.locator(".pop-item", { hasText: "anthropic/claude-4" });
    const secondRow = modelPop.locator(".pop-item", { hasText: "openai/gpt-5.4" });
    const effortSection = modelPop.locator("[data-effort-section]");
    const highPill = effortSection.locator('[data-effort-option="high"]');

    await expect(effortSection).toHaveAttribute("data-effort-model", "anthropic/claude-4");

    // Verify geometry: effort section sits directly beneath firstRow and ABOVE secondRow.
    const firstBox = (await firstRow.boundingBox())!;
    const effBox = (await effortSection.boundingBox())!;
    const secondBox = (await secondRow.boundingBox())!;
    const pillBox = (await highPill.boundingBox())!;

    expect(effBox.y).toBeGreaterThanOrEqual(firstBox.y + firstBox.height - 1);
    expect(effBox.y + effBox.height).toBeLessThanOrEqual(secondBox.y + 1);

    // Move pointer in small steps from firstRow down to highPill: target model never switches.
    await page.mouse.move(firstBox.x + firstBox.width / 2, firstBox.y + firstBox.height / 2);
    await page.mouse.move(pillBox.x + pillBox.width / 2, pillBox.y + pillBox.height / 2, {
      steps: 10,
    });
    await expect(effortSection).toHaveAttribute("data-effort-model", "anthropic/claude-4");

    await page.mouse.click(pillBox.x + pillBox.width / 2, pillBox.y + pillBox.height / 2);
    await expect(modelPop).toHaveCount(0);

    const setModelCall = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(setModelCall?.model).toBe("anthropic/claude-4");
    expect(setModelCall?.reasoning_effort).toBe("high");
  });

  test("Composer exposes combobox ARIA (role, aria-multiline, aria-expanded, aria-controls, aria-activedescendant)", async ({
    page,
  }) => {
    await setupComposerMock(page);
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto("/?pt_token=test");

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();
    await expect(composer).toHaveAttribute("role", "combobox");
    await expect(composer).toHaveAttribute("aria-multiline", "true");
    await expect(composer).toHaveAttribute("aria-expanded", "false");

    await composer.click();
    await page.keyboard.type("/");

    const listbox = page.locator('.suggestions[role="listbox"]');
    await expect(listbox).toBeVisible();
    const listboxId = await listbox.getAttribute("id");
    expect(listboxId).toBeTruthy();

    await expect(composer).toHaveAttribute("aria-expanded", "true");
    await expect(composer).toHaveAttribute("aria-controls", listboxId!);

    const firstOptId = await listbox.locator('[role="option"]').nth(0).getAttribute("id");
    const secondOptId = await listbox.locator('[role="option"]').nth(1).getAttribute("id");
    expect(firstOptId).toBeTruthy();
    expect(secondOptId).toBeTruthy();
    await expect(composer).toHaveAttribute("aria-activedescendant", firstOptId!);

    await page.keyboard.press("ArrowDown");
    await expect(composer).toHaveAttribute("aria-activedescendant", secondOptId!);
  });
});

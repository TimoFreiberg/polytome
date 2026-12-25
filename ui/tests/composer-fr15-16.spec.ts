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

async function setupComposerMock(
  page: Page,
  opts?: {
    models?: Array<{
      locator: string;
      provider: string;
      family: string;
      reasoning_efforts: string[];
      default_reasoning?: string;
    }>;
  },
) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  let activeModel = "anthropic/claude-4";
  let activeEffort: string | null = "medium";
  let currentGoal: { lifecycle: string; text: string } | null = null;

  const models = opts?.models ?? [
    {
      locator: "anthropic/claude-4",
      provider: "anthropic",
      family: "claude-4",
      reasoning_efforts: ["low", "medium", "high"],
      default_reasoning: "medium",
    },
    {
      locator: "openai/gpt-5.4",
      provider: "openai",
      family: "gpt-5",
      reasoning_efforts: ["low", "medium", "high", "max"],
      default_reasoning: "high",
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

    // Open a new-session draft (Cmd+N): project selector renders ABOVE .compose,
    // Permission mode is omitted, and [+], [Facet], [Model & Effort] stay pinned at the exact same x positions!
    const activePositions = {
      attach: (await attachBtn.boundingBox())!.x,
      facet: (await facetBtn.boundingBox())!.x,
      model: (await modelBtn.boundingBox())!.x,
    };
    await editor.click();
    await page.keyboard.press("Meta+KeyN");
    const projectBtn = page.locator("[data-composer-project]");
    await expect(projectBtn).toBeVisible();
    await expect(compose.locator('[data-popup-trigger="permissions"]')).toHaveCount(0);
    const draftBoxes = {
      attach: (await attachBtn.boundingBox())!,
      facet: (await facetBtn.boundingBox())!,
      model: (await modelBtn.boundingBox())!,
    };
    expect(Math.abs(draftBoxes.attach.x - activePositions.attach)).toBeLessThanOrEqual(1);
    expect(Math.abs(draftBoxes.facet.x - activePositions.facet)).toBeLessThanOrEqual(1);
    expect(draftBoxes.model.x).toBeGreaterThanOrEqual(
      draftBoxes.facet.x + draftBoxes.facet.width - 1,
    );
    expect(
      draftBoxes.model.x - (draftBoxes.facet.x + draftBoxes.facet.width),
    ).toBeLessThan(24);
    const projectBox = (await projectBtn.boundingBox())!;
    const composeBox = (await compose.boundingBox())!;
    expect(projectBox.y + projectBox.height).toBeLessThanOrEqual(composeBox.y + 2);
  });

  test("model picker shows same-line progressive segmented effort control without vertical jumping", async ({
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

    // Legacy portal side-flyout and expanding drawer are completely gone.
    await expect(page.locator("[data-effort-flyout]")).toHaveCount(0);
    await expect(modelPop.locator("[data-effort-section]")).toHaveCount(0);
    await expect(modelPop.locator('[data-effort-option="default"]')).toHaveCount(0);

    const claudeRow = modelPop.locator('[data-model-locator="anthropic/claude-4"]');
    const gptRow = modelPop.locator('[data-model-locator="openai/gpt-5.4"]');
    const geminiRow = modelPop.locator('[data-model-locator="google/gemini-flash"]');

    // Active model row always displays its same-line segmented effort strip with "Med" active.
    const claudeStrip = claudeRow.locator("[data-effort-strip]");
    await expect(claudeStrip).toBeVisible();
    await expect(claudeStrip.locator('[aria-checked="true"]')).toHaveAttribute(
      "data-effort-option",
      "medium",
    );
    await expect(claudeStrip.locator('[aria-checked="true"]')).toHaveText("Med");

    // Inactive model row with efforts shows quiet hint (signal bars + default effort short label) at rest.
    await expect(gptRow.locator("[data-effort-hint]")).toBeVisible();
    await expect(gptRow.locator("[data-effort-hint]")).toContainText("High");
    await expect(gptRow.locator("[data-effort-strip]")).toHaveCount(0);

    // Inactive model without reasoning_efforts shows muted provider name.
    await expect(geminiRow.locator(".model-row-provider")).toHaveText("google");

    // Measure row y-positions before hover to verify zero vertical list jumping!
    const geminiBeforeY = (await geminiRow.boundingBox())!.y;

    // Hovering openai/gpt-5.4 swaps its quiet hint in-place for its segmented strip with default_reasoning ("high") softly pre-highlighted.
    await gptRow.hover();
    const gptStrip = gptRow.locator("[data-effort-strip]");
    await expect(gptStrip).toBeVisible();
    await expect(gptStrip.locator('[data-effort-option="max"]')).toBeVisible();
    await expect(gptStrip.locator('[data-effort-option="high"]')).toHaveClass(/default-hint/);
    // Active model row STILL displays its own strip while another row is hovered.
    await expect(claudeStrip).toBeVisible();
    // Zero vertical list jumping!
    const geminiAfterY = (await geminiRow.boundingBox())!.y;
    expect(Math.abs(geminiAfterY - geminiBeforeY)).toBeLessThanOrEqual(1);

    // Clicking the model name (left side) selects openai/gpt-5.4 with its default_reasoning ("high").
    await gptRow.locator(".model-row-main").click();
    await expect(modelPop).toHaveCount(0);
    const clickModelCall = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(clickModelCall?.model).toBe("openai/gpt-5.4");
    expect(clickModelCall?.reasoning_effort).toBe("high");

    // Reopen and click a specific effort segment ("max") on openai/gpt-5.4 in 1 click.
    await modelBtn.click();
    await expect(modelPop).toBeVisible();
    await modelPop
      .locator('[data-model-locator="openai/gpt-5.4"] [data-effort-option="max"]')
      .click();
    await expect(modelPop).toHaveCount(0);

    const setModelCall = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(setModelCall?.model).toBe("openai/gpt-5.4");
    expect(setModelCall?.reasoning_effort).toBe("max");
    await expect(modelBtn).toContainText("openai/gpt-5.4");
    await expect(modelBtn).toContainText("max");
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
    const effortStrip = modelPop.locator("[data-effort-strip]").first();
    await expect(modelPop).toBeVisible();
    await expect(effortStrip).toBeVisible();
    await expect(page.locator("[data-effort-flyout]")).toHaveCount(0);

    const geom = await page.evaluate(() => {
      const fl = document.querySelector<HTMLElement>(
        '[data-floating-composer="true"]',
      )!;
      const pop = document.querySelector<HTMLElement>(
        '[data-session-popup="model"]',
      )!;
      const eff = pop.querySelector<HTMLElement>("[data-effort-strip]")!;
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
    expect(geom.effHeight).toBeGreaterThan(18);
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

  test("keyboard ArrowRight steps inline effort slider directly without moving focus and compose-bar stays single-row in narrow panes", async ({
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
    const filterInput = modelPop.getByLabel("Filter models");
    const claudeStrip = modelPop.locator(
      '[data-model-locator="anthropic/claude-4"] [data-effort-strip]',
    );
    await expect(modelPop).toBeVisible();
    await expect(claudeStrip).toBeVisible();
    await expect(filterInput).toBeFocused();

    // Active model is anthropic/claude-4 with effort "medium".
    // Single ArrowRight immediately previews "high" while focus stays in the empty filter input.
    await page.keyboard.press("ArrowRight");
    await expect(filterInput).toBeFocused();
    await expect(claudeStrip.locator('[data-effort-option="high"]')).toHaveClass(/chosen/);
    await expect(claudeStrip.locator('[data-effort-option="high"]')).toHaveClass(/kbd-seg/);
    await expect(claudeStrip.locator('[data-effort-option="medium"]')).not.toHaveClass(/chosen/);

    // Additional ArrowRight clamps at the top end ("high") instead of wrapping to "low".
    await page.keyboard.press("ArrowRight");
    await expect(claudeStrip.locator('[data-effort-option="high"]')).toHaveClass(/chosen/);

    await page.keyboard.press("Enter");
    await expect(modelPop).toHaveCount(0);

    const setModelCall = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(setModelCall?.model).toBe("anthropic/claude-4");
    expect(setModelCall?.reasoning_effort).toBe("high");
    await expect(modelBtn).toContainText("high");

    // Keyboard ArrowDown (focus row 0) -> ArrowDown (row 1) -> ArrowRight -> Enter switches to openai/gpt-5.4 + max.
    await modelBtn.click();
    await expect(modelPop).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    const gptRow = modelPop.locator('[data-model-locator="openai/gpt-5.4"]');
    const gptStrip = gptRow.locator("[data-effort-strip]");
    await expect(gptStrip).toBeVisible();
    await expect(gptRow.locator(".model-row-main")).toBeFocused();

    await page.keyboard.press("ArrowRight");
    await expect(gptRow.locator(".model-row-main")).toBeFocused();
    await expect(gptStrip.locator('[data-effort-option="max"]')).toHaveClass(/chosen/);
    await expect(gptStrip.locator('[data-effort-option="high"]')).not.toHaveClass(/default-hint/);

    await page.keyboard.press("Enter");
    await expect(modelPop).toHaveCount(0);
    const kbdSwitchCall = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(kbdSwitchCall?.model).toBe("openai/gpt-5.4");
    expect(kbdSwitchCall?.reasoning_effort).toBe("max");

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

    // Inline effort strip remains fully inside the model popover at narrow width.
    await modelBtn.click();
    await expect(modelPop).toBeVisible();
    const activeStrip = modelPop.locator("[data-effort-strip]").first();
    await expect(activeStrip).toBeVisible();
    const popBox = (await modelPop.boundingBox())!;
    const effBox = (await activeStrip.boundingBox())!;
    expect(effBox.x).toBeGreaterThanOrEqual(popBox.x);
    expect(effBox.x + effBox.width).toBeLessThanOrEqual(popBox.x + popBox.width + 1);
  });

  test("empty filter ArrowLeft steps down one effort level, clamps at index 0 without wrapping, and Enter commits", async ({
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
    const filterInput = modelPop.getByLabel("Filter models");
    const claudeStrip = modelPop.locator(
      '[data-model-locator="anthropic/claude-4"] [data-effort-strip]',
    );
    await expect(filterInput).toBeFocused();
    await expect(claudeStrip.locator('[data-effort-option="low"]')).toHaveAttribute(
      "tabindex",
      "-1",
    );

    // Active effort is "medium" (idx 1). One ArrowLeft steps down to "low" (idx 0) without focusing .effort-seg.
    await page.keyboard.press("ArrowLeft");
    await expect(filterInput).toBeFocused();
    await expect(claudeStrip.locator('[data-effort-option="low"]')).toHaveClass(/chosen/);
    await expect(claudeStrip.locator('[data-effort-option="low"]')).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(claudeStrip.locator('[data-effort-option="medium"]')).not.toHaveClass(/chosen/);

    // Another ArrowLeft clamps at index 0 ("low"), never wrapping to "high".
    await page.keyboard.press("ArrowLeft");
    await expect(filterInput).toBeFocused();
    await expect(claudeStrip.locator('[data-effort-option="low"]')).toHaveClass(/chosen/);
    await expect(claudeStrip.locator('[data-effort-option="high"]')).not.toHaveClass(/chosen/);

    // Enter commits the stepped effort ("low").
    await page.keyboard.press("Enter");
    await expect(modelPop).toHaveCount(0);
    const setModelCall = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(setModelCall?.model).toBe("anthropic/claude-4");
    expect(setModelCall?.reasoning_effort).toBe("low");
  });

  test("filter query preserves caret and Alt+Arrow editing, Tab/Shift+Tab cycle between filter and row, and ArrowDown+ArrowLeft commits stepped effort", async ({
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
    const filterInput = modelPop.getByLabel("Filter models");
    await expect(filterInput).toBeFocused();

    // Typing a query keeps standard ArrowLeft/ArrowRight and Alt+ArrowLeft caret editing intact.
    await page.keyboard.type("gpt-5");
    const gptRow = modelPop.locator('[data-model-locator="openai/gpt-5.4"]');
    const gptStrip = gptRow.locator("[data-effort-strip]");
    await expect(gptRow).toBeVisible();
    await expect(gptRow).toHaveClass(/kbd-active/);
    await expect(gptStrip.locator('[data-effort-option="high"]')).toHaveClass(/default-hint/);

    const getCaret = () =>
      filterInput.evaluate((el) => (el as HTMLInputElement).selectionStart);
    expect(await getCaret()).toBe(5);

    await page.keyboard.press("ArrowLeft");
    expect(await getCaret()).toBe(4);
    await expect(gptStrip.locator('[data-effort-option="high"]')).toHaveClass(/default-hint/);
    await expect(gptStrip.locator(".chosen")).toHaveCount(0);

    await page.keyboard.press("ArrowRight");
    expect(await getCaret()).toBe(5);

    await page.keyboard.press("Alt+ArrowLeft");
    expect(await getCaret()).toBeLessThan(5);
    await expect(gptStrip.locator(".chosen")).toHaveCount(0);

    // Tab moves focus directly to the highlighted row's .model-row-main without changing activeModelIdx.
    await page.keyboard.press("Tab");
    const gptMain = gptRow.locator(".model-row-main");
    await expect(gptMain).toBeFocused();
    await expect(gptRow).toHaveClass(/kbd-active/);

    // ArrowLeft on the focused row steps effort from default "high" to "medium".
    await page.keyboard.press("ArrowLeft");
    await expect(gptMain).toBeFocused();
    await expect(gptStrip.locator('[data-effort-option="medium"]')).toHaveClass(/chosen/);

    // Shift+Tab returns focus cleanly to the filter input; Tab returns to the row without hitting .effort-seg.
    await page.keyboard.press("Shift+Tab");
    await expect(filterInput).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(gptMain).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(filterInput).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(gptMain).toBeFocused();

    // Enter commits the stepped effort ("medium"), not the model default ("high").
    await page.keyboard.press("Enter");
    await expect(modelPop).toHaveCount(0);
    const tabCommit = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(tabCommit?.model).toBe("openai/gpt-5.4");
    expect(tabCommit?.reasoning_effort).toBe("medium");

    // Reopen, type a query matching multiple rows, press ArrowDown to focus row 0 without advancing,
    // then press ArrowDown again to advance to row 1's .model-row-main, step effort, and commit.
    await modelBtn.click();
    await expect(filterInput).toBeFocused();
    await page.keyboard.type("/");
    await page.keyboard.press("ArrowDown");
    await expect(
      modelPop.locator(
        '[data-model-locator="anthropic/claude-4"] .model-row-main',
      ),
    ).toBeFocused();
    await page.keyboard.press("ArrowDown");
    const gptRow2 = modelPop.locator('[data-model-locator="openai/gpt-5.4"]');
    await expect(gptRow2.locator(".model-row-main")).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(
      gptRow2.locator('[data-effort-option="low"]'),
    ).toHaveClass(/chosen/);
    await page.keyboard.press("Enter");
    await expect(modelPop).toHaveCount(0);
    const downCommit = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(downCommit?.model).toBe("openai/gpt-5.4");
    expect(downCommit?.reasoning_effort).toBe("low");
  });

  test("typing a filter query then ArrowDown keeps focus on the first matching model for effort adjustment, and a second ArrowDown advances", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    const { rpcCalls } = await setupComposerMock(page, {
      models: [
        {
          locator: "anthropic/claude-4",
          provider: "anthropic",
          family: "claude-4",
          reasoning_efforts: ["low", "medium", "high"],
          default_reasoning: "medium",
        },
        {
          locator: "astra",
          provider: "google",
          family: "astra",
          reasoning_efforts: ["low", "medium", "high"],
          default_reasoning: "medium",
        },
        {
          locator: "astra-bedrock",
          provider: "bedrock",
          family: "astra-bedrock",
          reasoning_efforts: ["low", "medium", "high"],
          default_reasoning: "medium",
        },
      ],
    });
    await page.goto("/?pt_token=test");

    const modelBtn = page.locator('[data-popup-trigger="model"]');
    const modelPop = page.locator('[data-session-popup="model"]');
    const filterInput = modelPop.getByLabel("Filter models");

    // 1. Type "astra" matching "astra" (idx 0) and "astra-bedrock" (idx 1).
    // First ArrowDown moves focus from the filter input to "astra" without advancing to "astra-bedrock".
    await modelBtn.click();
    await expect(filterInput).toBeFocused();
    await page.keyboard.type("astra");

    const astraRow = modelPop.locator('[data-model-locator="astra"]');
    const bedrockRow = modelPop.locator('[data-model-locator="astra-bedrock"]');
    await expect(astraRow).toHaveClass(/kbd-active/);
    await expect(bedrockRow).not.toHaveClass(/kbd-active/);

    await page.keyboard.press("ArrowDown");
    await expect(astraRow).toHaveClass(/kbd-active/);
    await expect(astraRow.locator(".model-row-main")).toBeFocused();
    await expect(bedrockRow).not.toHaveClass(/kbd-active/);

    // ArrowRight immediately steps "astra" effort from default "medium" to "high", Enter commits "astra" + "high".
    await page.keyboard.press("ArrowRight");
    await expect(
      astraRow.locator('[data-effort-option="high"]'),
    ).toHaveClass(/chosen/);
    await page.keyboard.press("Enter");
    await expect(modelPop).toHaveCount(0);

    const firstCommit = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(firstCommit?.model).toBe("astra");
    expect(firstCommit?.reasoning_effort).toBe("high");

    // 2. Reopen, filter "astra" again: first ArrowDown focuses "astra", second ArrowDown advances to "astra-bedrock".
    await modelBtn.click();
    await expect(filterInput).toBeFocused();
    await page.keyboard.type("astra");

    await page.keyboard.press("ArrowDown");
    await expect(astraRow.locator(".model-row-main")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(bedrockRow).toHaveClass(/kbd-active/);
    await expect(bedrockRow.locator(".model-row-main")).toBeFocused();

    await page.keyboard.press("ArrowLeft");
    await expect(
      bedrockRow.locator('[data-effort-option="low"]'),
    ).toHaveClass(/chosen/);
    await page.keyboard.press("Enter");
    await expect(modelPop).toHaveCount(0);

    const secondCommit = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(secondCommit?.model).toBe("astra-bedrock");
    expect(secondCommit?.reasoning_effort).toBe("low");
  });

  test("keyboard ArrowDown from an inactive model with previewed effort keeps focus on the next model row and Enter commits", async ({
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
    await expect(modelPop).toBeVisible();

    // Active model is anthropic/claude-4 (idx 0). First ArrowDown focuses idx 0, second advances to inactive openai/gpt-5.4 (idx 1),
    // ArrowRight previews "max" while keeping focus on .model-row-main, ArrowDown to google/gemini-flash (idx 2), Enter to commit.
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    const gptRow = modelPop.locator('[data-model-locator="openai/gpt-5.4"]');
    const gptStrip = gptRow.locator("[data-effort-strip]");
    await expect(gptStrip).toBeVisible();
    await expect(gptRow.locator(".model-row-main")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(gptRow.locator(".model-row-main")).toBeFocused();
    await expect(gptStrip.locator('[data-effort-option="max"]')).toHaveClass(/chosen/);

    await page.keyboard.press("ArrowDown");
    await expect(
      modelPop.locator(
        '[data-model-locator="google/gemini-flash"] .model-row-main',
      ),
    ).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(modelPop).toHaveCount(0);
    const setModelCall = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(setModelCall?.model).toBe("google/gemini-flash");
  });

  test("pointer movement across another row while an inactive model's effort is keyboard-previewed does not hijack Enter", async ({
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
    await expect(modelPop).toBeVisible();

    // Keyboard-preview the "max" effort segment on inactive model openai/gpt-5.4 (idx 1).
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    const gptRow = modelPop.locator('[data-model-locator="openai/gpt-5.4"]');
    const gptStrip = gptRow.locator("[data-effort-strip]");
    await expect(gptStrip).toBeVisible();
    await page.keyboard.press("ArrowRight");
    const maxSeg = gptStrip.locator('[data-effort-option="max"]');
    await expect(maxSeg).toHaveClass(/chosen/);
    await expect(gptRow.locator(".model-row-main")).toBeFocused();

    // Move the pointer across another row (google/gemini-flash, idx 2) without clicking.
    const geminiRow = modelPop.locator(
      '[data-model-locator="google/gemini-flash"]',
    );
    const geminiBox = (await geminiRow.boundingBox())!;
    await page.mouse.move(
      geminiBox.x + 20,
      geminiBox.y + geminiBox.height / 2,
    );
    await page.mouse.move(
      geminiBox.x + geminiBox.width / 2,
      geminiBox.y + geminiBox.height / 2,
      { steps: 6 },
    );

    // The previewed effort strip and keyboard choice must stay intact.
    await expect(gptRow).toHaveClass(/kbd-active/);
    await expect(geminiRow).not.toHaveClass(/kbd-active/);
    await expect(maxSeg).toHaveClass(/chosen/);
    await expect(gptRow.locator(".model-row-main")).toBeFocused();

    // Pressing Enter must commit the keyboard-selected model + effort, not the hovered row.
    await page.keyboard.press("Enter");
    await expect(modelPop).toHaveCount(0);
    const setModelCall = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(setModelCall?.model).toBe("openai/gpt-5.4");
    expect(setModelCall?.reasoning_effort).toBe("max");
  });

  test("pointer movement across another row before an effort step keeps focus and Enter synchronized", async ({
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
    await expect(modelPop).toBeVisible();

    // ArrowDown enters list at idx 0, second ArrowDown focuses openai/gpt-5.4 (idx 1) before any effort preview is active.
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    const gptRow = modelPop.locator('[data-model-locator="openai/gpt-5.4"]');
    await expect(gptRow).toHaveClass(/kbd-active/);
    await expect(gptRow.locator(".model-row-main")).toBeFocused();

    // Moving the pointer onto google/gemini-flash (idx 2) updates both active target and button focus.
    const geminiRow = modelPop.locator(
      '[data-model-locator="google/gemini-flash"]',
    );
    const geminiBox = (await geminiRow.boundingBox())!;
    await page.mouse.move(
      geminiBox.x + 20,
      geminiBox.y + geminiBox.height / 2,
    );
    await page.mouse.move(
      geminiBox.x + geminiBox.width / 2,
      geminiBox.y + geminiBox.height / 2,
      { steps: 6 },
    );

    await expect(geminiRow).toHaveClass(/kbd-active/);
    await expect(geminiRow.locator(".model-row-main")).toBeFocused();
    await expect(gptRow).not.toHaveClass(/kbd-active/);

    // Enter commits the focused row consistently.
    await page.keyboard.press("Enter");
    await expect(modelPop).toHaveCount(0);
    const setModelCall = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(setModelCall?.model).toBe("google/gemini-flash");
  });

  test("Space and clicking the previewed model row both commit the previewed reasoning effort", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    const { rpcCalls } = await setupComposerMock(page);
    await page.goto("/?pt_token=test");

    const modelBtn = page.locator('[data-popup-trigger="model"]');
    const modelPop = page.locator('[data-session-popup="model"]');

    // 1. ArrowDown into list then ArrowDown to openai/gpt-5.4 (default "high"), ArrowRight to preview "max", then press Space.
    await modelBtn.click();
    await expect(modelPop).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    const gptRow = modelPop.locator('[data-model-locator="openai/gpt-5.4"]');
    await expect(gptRow.locator(".model-row-main")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(
      gptRow.locator('[data-effort-option="max"]'),
    ).toHaveAttribute("aria-checked", "true");

    await page.keyboard.press("Space");
    await expect(modelPop).toHaveCount(0);
    const spaceCall = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(spaceCall?.model).toBe("openai/gpt-5.4");
    expect(spaceCall?.reasoning_effort).toBe("max");

    // 2. Reopen, ArrowUp to anthropic/claude-4 (default "medium"), ArrowLeft to preview "low", then click the row button.
    await modelBtn.click();
    await expect(modelPop).toBeVisible();
    await page.keyboard.press("ArrowUp");
    const claudeRow = modelPop.locator(
      '[data-model-locator="anthropic/claude-4"]',
    );
    await expect(claudeRow.locator(".model-row-main")).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(
      claudeRow.locator('[data-effort-option="low"]'),
    ).toHaveAttribute("aria-checked", "true");

    await claudeRow.locator(".model-row-main").click();
    await expect(modelPop).toHaveCount(0);
    const clickCall = rpcCalls.filter((c) => c.type === "set_model").at(-1);
    expect(clickCall?.model).toBe("anthropic/claude-4");
    expect(clickCall?.reasoning_effort).toBe("low");
  });

  test("effort strip renders inline on the same row as the targeted model, cache-pill is non-interactive, and MCP rows show status dots", async ({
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

    const firstRow = modelPop.locator('[data-model-locator="anthropic/claude-4"]');
    const effortStrip = firstRow.locator("[data-effort-strip]");
    const highSeg = effortStrip.locator('[data-effort-option="high"]');

    await expect(effortStrip).toHaveAttribute("data-effort-model", "anthropic/claude-4");

    // Verify geometry: effort strip sits on the SAME line as firstRow (to the right of the model name).
    const firstBox = (await firstRow.boundingBox())!;
    const effBox = (await effortStrip.boundingBox())!;
    const segBox = (await highSeg.boundingBox())!;

    expect(effBox.y).toBeGreaterThanOrEqual(firstBox.y - 2);
    expect(effBox.y + effBox.height).toBeLessThanOrEqual(firstBox.y + firstBox.height + 2);

    // Move pointer horizontally from model name to high segment: target model never switches.
    await page.mouse.move(firstBox.x + 24, firstBox.y + firstBox.height / 2);
    await page.mouse.move(segBox.x + segBox.width / 2, segBox.y + segBox.height / 2, {
      steps: 10,
    });
    await expect(effortStrip).toHaveAttribute("data-effort-model", "anthropic/claude-4");

    await page.mouse.click(segBox.x + segBox.width / 2, segBox.y + segBox.height / 2);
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

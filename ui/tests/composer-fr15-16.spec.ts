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
});

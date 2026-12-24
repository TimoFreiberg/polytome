import { test, expect, type Page } from "@playwright/test";

function makeSession(
  id: string,
  title: string,
  extra: Record<string, unknown> = {},
) {
  return {
    session_key: `local:${id}`,
    host_id: "local",
    session_id: id,
    title,
    project_path: "/tmp/polytome",
    project_name: "polytome",
    lifecycle: "live",
    activity: "idle",
    active_model: "anthropic/claude-4",
    active_facet: "execute",
    updated_at: "2026-12-20T00:00:00Z",
    unread: false,
    pinned: false,
    pending_interrogatives: 0,
    ...extra,
  };
}

async function setupHarness(
  page: Page,
  opts?: {
    sessions?: Array<ReturnType<typeof makeSession>>;
    initLocalStorage?: Record<string, string>;
  },
) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  const sessions = opts?.sessions ?? [
    makeSession("sess-1", "Primary Session"),
    makeSession("sess-2", "Snoozed Session", {
      snoozed_until: "2099-01-01T00:00:00Z",
    }),
  ];

  if (opts?.initLocalStorage) {
    const entries = opts.initLocalStorage;
    await page.addInitScript((kv) => {
      for (const [k, v] of Object.entries(kv)) {
        localStorage.setItem(k, v);
      }
    }, entries);
  }

  const headerState = {
    title: "Primary Session",
    project_cwd: "/tmp/polytome",
    cwd: "/tmp/polytome",
    active_facet: "execute",
    active_model: "anthropic/claude-4",
    reasoning_effort: "medium",
    permission_monitor: "standard",
    notification_autodrain: true,
    notification_autodrain_known: true,
    current_goal: null,
    model_options: { temperature: 0.2 },
  };

  const makeSnapshot = (sessionKey: string) => ({
    session_key: sessionKey,
    daemon_epoch: "epoch-1",
    header: { ...headerState },
    transcript: [
      {
        kind: "turn",
        turn_id: "t-1",
        prompt_id: "p-1",
        user_prompt: { text: "Hello" },
        pre_answer_prose: [],
        activity_groups: [],
        final_answer_markdown: "Hi there.",
        completion: { state: "completed_collapsed" },
      },
    ],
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
        { name: "plan", description: "Plan only" },
      ],
      models: [
        {
          locator: "anthropic/claude-4",
          provider: "anthropic",
          family: "claude-4",
          reasoning_efforts: ["low", "medium", "high"],
        },
      ],
      mcp_servers: [
        {
          name: "github",
          enabled: true,
          state: "connected",
          tool_count: 4,
        },
      ],
      plugins: [{ name: "sample-plugin", version: "1.0.0" }],
      slash_commands: [],
    },
    has_older_history: false,
    oldest_history_token: null,
  });

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { req, id } = JSON.parse(String(raw));
      if (!req || typeof req.type !== "string") return;
      rpcCalls.push(req);
      const reply = (data: unknown) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      switch (req.type) {
        case "get_bootstrap":
          return reply({
            sessions,
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        case "subscribe_session":
          return reply(makeSnapshot(String(req.session_key)));
        case "set_title":
          headerState.title = req.title ?? "";
          return reply({ applied: true });
        case "set_permission_monitor":
          headerState.permission_monitor = req.mode;
          return reply({ applied: true });
        case "read_vfs":
          return reply({ content: "default.yaml" });
        default:
          return reply({ applied: true });
      }
    });
  });

  await page.goto("/?live=1");
  await expect(page.locator('[data-popup-trigger="permissions"]')).toBeVisible({
    timeout: 15_000,
  });
  return { rpcCalls };
}

test("opening Cmd+K modal dismisses open permission picker and typing Space never calls set_permission_monitor", async ({
  page,
}) => {
  const { rpcCalls } = await setupHarness(page);

  await page.locator('[data-popup-trigger="permissions"]').click();
  const permPop = page.locator('[data-session-popup="permissions"]');
  await expect(permPop).toBeVisible();

  // Move keyboard highlight to Bypass so a leaked Space/Enter would invoke set_permission_monitor.
  await page.keyboard.press("ArrowDown");

  // Open command palette modal via Cmd+K.
  await page.keyboard.press("Meta+KeyK");
  const paletteDialog = page.locator('[role="dialog"][aria-modal="true"]');
  await expect(paletteDialog).toBeVisible();

  // Background permission picker must be dismissed immediately on modal mount.
  await expect(permPop).toHaveCount(0);

  // Typing spaces and pressing Enter inside the modal must never trigger set_permission_monitor.
  await page.keyboard.type("hello world ");
  expect(
    rpcCalls.filter((c) => c.type === "set_permission_monitor"),
  ).toHaveLength(0);

  await page.keyboard.press("Escape");
  await expect(paletteDialog).toHaveCount(0);
});

test("Advanced popup drops duplicate Permission monitor input and moves raw diagnostics into Session info disclosure", async ({
  page,
}) => {
  const { rpcCalls } = await setupHarness(page);

  await page.locator('[data-popup-trigger="settings"]').click();
  const settingsPop = page.locator("[data-settings-popover]");
  await expect(settingsPop).toBeVisible();

  // Session info disclosure lives in Session & MCP and is collapsed by default.
  const infoDisclosure = settingsPop.locator("[data-session-info-disclosure]");
  await expect(infoDisclosure).toBeVisible();
  await expect(infoDisclosure).not.toHaveAttribute("open", "");

  // Navigate to Advanced: no duplicate Permission monitor input, no VFS dump, no raw plugins/model_options JSON dumps.
  await settingsPop.getByRole("button", { name: "Advanced" }).click();
  await expect(settingsPop.getByText("Notification autodrain")).toBeVisible();
  await expect(settingsPop.getByLabel("Permission monitor")).toHaveCount(0);
  await expect(
    settingsPop.getByRole("button", { name: "Save monitor" }),
  ).toHaveCount(0);
  await expect(settingsPop.getByLabel("VFS path")).toHaveCount(0);
  await expect(
    settingsPop.getByRole("button", { name: "Inspect VFS" }),
  ).toHaveCount(0);
  await expect(settingsPop).not.toContainText("sample-plugin");
  await expect(settingsPop).not.toContainText('"temperature": 0.2');

  // Back to Session & MCP -> expand Session info disclosure to inspect read-only diagnostics & VFS.
  await settingsPop.getByRole("button", { name: "Back" }).click();
  await infoDisclosure.locator("summary").click();
  await expect(infoDisclosure).toContainText("sample-plugin");
  await expect(infoDisclosure).toContainText('"temperature": 0.2');
  await infoDisclosure.getByRole("button", { name: "Inspect VFS" }).click();
  await expect
    .poll(() => rpcCalls.filter((c) => c.type === "read_vfs").length)
    .toBe(1);
});

test("session-settings title Enter ignores IME composition (isComposing and keyCode 229) and submits on normal Enter", async ({
  page,
}) => {
  const { rpcCalls } = await setupHarness(page);

  await page.locator('[data-popup-trigger="settings"]').click();
  const settingsPop = page.locator("[data-settings-popover]");
  const titleInput = settingsPop.getByLabel("Title");
  await expect(titleInput).toBeVisible();
  await titleInput.fill("IME Draft Title");

  // Dispatch IME Enter with isComposing: true -> must NOT call set_title.
  await titleInput.evaluate((el) => {
    const ev = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    el.dispatchEvent(ev);
  });

  // Dispatch IME Enter with keyCode: 229 -> must NOT call set_title.
  await titleInput.evaluate((el) => {
    const ev = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(ev, "keyCode", { value: 229 });
    el.dispatchEvent(ev);
  });

  expect(rpcCalls.filter((c) => c.type === "set_title")).toHaveLength(0);

  // Normal Enter submits set_title.
  await titleInput.press("Enter");
  await expect
    .poll(() => rpcCalls.filter((c) => c.type === "set_title").length)
    .toBe(1);
  expect(rpcCalls.find((c) => c.type === "set_title")?.title).toBe(
    "IME Draft Title",
  );
});

test("unbound shortcuts omit trailing () in Controls tooltips and .session-unsnooze is allowlisted in TooltipHost", async ({
  page,
}) => {
  await setupHarness(page, {
    initLocalStorage: {
      "keys.bindings.v1": JSON.stringify({
        facetMenu: [],
        modelMenu: [],
        mcpMenu: [],
      }),
    },
  });

  await expect(page.locator('[data-popup-trigger="facet"]')).toHaveAttribute(
    "title",
    "Switch facet",
  );
  await expect(page.locator('[data-popup-trigger="model"]')).toHaveAttribute(
    "title",
    "Switch model & effort",
  );
  await expect(page.locator('[data-popup-trigger="settings"]')).toHaveAttribute(
    "title",
    "Open Session settings",
  );

  // Snooze the second session via context menu, then hover .session-unsnooze to verify custom TooltipHost allowlist.
  await page
    .locator('[data-session-id="local:sess-2"]')
    .click({ button: "right" });
  await page.locator("[data-ctx-snooze-1h]").click();
  const snoozedRow = page.locator(
    '[data-snoozed-section] [data-session-id="local:sess-2"]',
  );
  await expect(snoozedRow).toBeVisible();
  await snoozedRow.hover();
  const unsnoozeBtn = snoozedRow.locator(".session-unsnooze");
  await expect(unsnoozeBtn).toBeVisible();
  await unsnoozeBtn.hover();
  const customTooltip = page.locator("[data-pt-tooltip]");
  await expect(customTooltip).toBeVisible({ timeout: 2_000 });
  await expect(customTooltip).toContainText(/unsnooze/i);
});

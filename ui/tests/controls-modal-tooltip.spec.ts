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
    onCompact?: (finish: (error?: string) => void) => void;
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
        case "compact_context":
          if (!opts?.onCompact) return reply({ applied: true });
          return opts.onCompact((message) => {
            if (!message) return reply({ applied: true });
            const error = { code: "unavailable", message };
            ws.send(JSON.stringify({ id, res: { ok: false, error } }));
          });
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

test("Session Info tab displays plugins, model options, VFS inspector, and keeps Advanced daemon controls collapsed by default", async ({
  page,
}) => {
  const { rpcCalls } = await setupHarness(page);

  await expect(page.locator('[data-popup-trigger="settings"]')).toHaveCount(0);

  await page.locator("[data-session-title-actions]").click();
  await page.locator("[data-ctx-session-info]").click();
  const infoPane = page.locator("[data-session-info-pane]");
  await expect(infoPane).toBeVisible();

  // Plugins and model options are visible in Session Info; Advanced is collapsed by default.
  await expect(infoPane).toContainText("sample-plugin");
  await expect(infoPane).toContainText('"temperature": 0.2');
  const advanced = infoPane.locator("[data-session-advanced]");
  await expect(advanced).toBeVisible();
  await expect(advanced).not.toHaveAttribute("open", "");

  // Expand Advanced: Notification autodrain is present, no duplicate Permission monitor input.
  await advanced.locator("> summary").click();
  await expect(advanced.getByText("Notification autodrain")).toBeVisible();
  await expect(advanced.getByLabel("Permission monitor")).toHaveCount(0);
  await expect(
    advanced.getByRole("button", { name: "Save monitor" }),
  ).toHaveCount(0);

  // VFS inspector triggers read_vfs RPC.
  await infoPane.getByRole("button", { name: "Inspect VFS" }).click();
  await expect
    .poll(() => rpcCalls.filter((c) => c.type === "read_vfs").length)
    .toBe(1);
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
  await expect(page.locator('[data-popup-trigger="settings"]')).toHaveCount(0);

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

test("draft popups announce their state and only allow supported settings", async ({
  page,
}) => {
  const { rpcCalls } = await setupHarness(page);
  await page.getByRole("button", { name: "New session in polytome" }).click();
  const facet = page.getByRole("button", { name: "Facet: Default facet" });
  const model = page.getByRole("button", { name: "Model: Default model" });
  const permissions = page.getByRole("button", {
    name: "Permission mode: Standard",
  });
  const context = page.getByRole("button", { name: "Context window" });
  await expect(facet).toHaveText("Default facet");
  await expect(model).toContainText("Default model");
  // Cache pill is hidden when cache state is unknown / no turns yet.
  await expect(page.locator("[data-cache-status]")).toHaveCount(0);
  for (const trigger of [facet, model, permissions, context]) {
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    const id = await trigger.getAttribute("aria-controls");
    expect(id).toBeTruthy();
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    const dialog = page.locator('[data-session-popup][role="dialog"]');
    await expect(dialog).toHaveId(id!);
    if (trigger === permissions || trigger === context) {
      await expect(dialog).toBeFocused();
      await expect(dialog).toHaveAccessibleDescription(
        /Send the first message/,
      );
      await expect(dialog.locator("button:enabled, input:enabled")).toHaveCount(
        0,
      );
      if (trigger === context) {
        await expect(dialog.getByLabel("Compact instructions")).toBeDisabled();
        await expect(
          dialog.getByText("Compact", { exact: true }),
        ).toBeDisabled();
      } else {
        await expect(
          dialog.getByRole("button", { name: /^Bypass / }).first(),
        ).toBeDisabled();
        await page.keyboard.press("Enter");
        await expect(dialog.locator(".error")).toHaveCount(0);
      }
    }
    await page.keyboard.press("Escape");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(trigger).toHaveAttribute("aria-controls", id!);
  }

  // Read-only draft permissions popup must not trap Tab or Shift+Tab.
  await permissions.click();
  const permDialog = page.locator('[data-session-popup="permissions"]');
  await expect(permDialog).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(permDialog).toHaveCount(0);
  await expect(context).toBeFocused();

  await permissions.click();
  await expect(permDialog).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(permDialog).toHaveCount(0);
  await expect(model).toBeFocused();

  await facet.click();
  await page
    .locator('[data-session-popup="facet"] .pop-item')
    .filter({ hasText: "Plan only" })
    .click();
  await expect(page.locator('[data-popup-trigger="facet"]')).toHaveText("plan");
  await model.click();
  await expect(page.locator("[data-model-idx]")).toBeEnabled();
  await page.locator('[data-effort-option="high"]').click();
  await expect(
    page.locator('[data-popup-trigger="model"]'),
  ).toHaveAccessibleName(/claude-4, high/);
  expect(
    rpcCalls.filter((r) =>
      ["set_permission_monitor", "compact_context", "clear_context"].includes(
        String(r.type),
      ),
    ),
  ).toEqual([]);
});

test("compact preserves failed submissions and newer edits, then clears on success", async ({
  page,
}) => {
  const pending: Array<(error?: string) => void> = [];
  const { rpcCalls } = await setupHarness(page, {
    onCompact: (finish) => pending.push(finish),
  });
  const trigger = page.locator('[data-popup-trigger="context"]');
  const input = page.getByLabel("Compact instructions");
  const button = page.locator("[data-compact-btn]");
  const submit = async () => {
    await button.click();
    await button.click();
    await expect.poll(() => pending.length).toBe(1);
  };
  await trigger.click();
  await input.fill("  Keep notes  ");
  await submit();
  expect(rpcCalls.find((r) => r.type === "compact_context")?.instructions).toBe(
    "Keep notes",
  );
  pending.shift()!("Compact failed");
  await expect(
    page.locator('[data-session-popup="context"] .error'),
  ).toContainText("Compact failed");
  await expect(input).toHaveValue("  Keep notes  ");
  await submit();
  await input.fill("Newer notes");
  pending.shift()!();
  await expect(input).toHaveCount(0);
  await trigger.click();
  await expect(input).toHaveValue("Newer notes");
  await submit();
  pending.shift()!();
  await expect(input).toHaveCount(0);
  await trigger.click();
  await expect(input).toHaveValue("");
});

import { test, expect, type Page } from "@playwright/test";

const MOD = process.platform === "darwin" ? "Meta" : "Control";

async function setupHarness(page: Page) {
  const rpcCalls: Array<Record<string, unknown>> = [];

  const headerState = {
    title: "Hover Guard Session",
    title_is_manual: false,
    starred: false,
    project_cwd: "/tmp/polytome",
    cwd: "/tmp/polytome",
    active_facet: "execute",
    active_model: "anthropic/claude-4",
    reasoning_effort: "medium",
    permission_monitor: "standard",
    notification_autodrain: true,
    notification_autodrain_known: true,
    current_goal: null,
    model_options: {},
  };

  const sessionSummary = {
    session_key: "local:hover-1",
    host_id: "local",
    remote_host_label: null,
    session_id: "hover-1",
    project_path: "/tmp/polytome",
    project_name: "polytome",
    title: "Hover Guard Session",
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
    warm_cache: { state: "unknown_or_cold" },
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  };

  const makeSnapshot = (sessionKey: string) => ({
    session_key: sessionKey,
    daemon_epoch: "epoch-1",
    cursor: "1",
    header: { ...headerState },
    transcript: [],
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
      catalog_revision: "1",
      context_clear_disabled: false,
      facets: [{ name: "execute", description: "Execute changes" }],
      models: [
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
          reasoning_efforts: ["low", "medium", "high"],
        },
        {
          locator: "google/gemini-2.5",
          provider: "google",
          family: "gemini",
          reasoning_efforts: [],
        },
      ],
      skills: [
        { name: "alpha-skill", description: "First skill" },
        { name: "beta-skill", description: "Second skill" },
        { name: "gamma-skill", description: "Third skill" },
      ],
      subagents: [],
      mcp_servers: [],
      plugins: [],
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
            sessions: [sessionSummary],
            archived_recent: [],
            slash_commands: [],
            hosts: [
              {
                host_id: "ssh:prod",
                label: "prod",
                alias: "prod",
                status: "connected",
              },
              {
                host_id: "ssh:staging",
                label: "staging",
                alias: "staging",
                status: "connected",
              },
            ],
          });
        case "subscribe_session":
          return reply(makeSnapshot(String(req.session_key)));
        case "set_model":
          headerState.active_model = String(req.model ?? "");
          return reply({ applied: true });
        case "list_projects":
          return reply({
            roots: ["~/src"],
            projects: [
              {
                host_id: "local",
                host_label: "local",
                project_path: "/tmp/polytome",
                project_name: "polytome",
                source: "active",
              },
              {
                host_id: "local",
                host_label: "local",
                project_path: "/tmp/alpha",
                project_name: "alpha",
                source: "discovered",
              },
              {
                host_id: "local",
                host_label: "local",
                project_path: "/tmp/beta",
                project_name: "beta",
                source: "discovered",
              },
            ],
          });
        case "search_session_files":
        case "search_project_files":
          return reply({
            entries: [
              { path: "src/alpha.ts", kind: "file" },
              { path: "src/beta.ts", kind: "file" },
              { path: "src/gamma.ts", kind: "file" },
            ],
          });
        default:
          return reply({ applied: true });
      }
    });
  });

  await page.goto("/?live=1");
  await expect(page.locator('[data-popup-trigger="model"]')).toBeVisible({
    timeout: 15_000,
  });
  return { rpcCalls };
}

test("model picker ignores stationary cursor on open and after arrow navigation until mouse moves", async ({
  page,
}) => {
  const { rpcCalls } = await setupHarness(page);

  // Measure where the 3rd model row (idx=2) renders, then close the popup.
  await page.keyboard.press(`${MOD}+Shift+KeyM`);
  const pop = page.locator('[data-session-popup="model"]');
  await expect(pop).toBeVisible();
  const row2 = pop.locator('[data-model-idx="2"]');
  await expect(row2).toBeVisible();
  const box = await row2.boundingBox();
  expect(box).not.toBeNull();
  await page.keyboard.press("Escape");
  await expect(pop).toHaveCount(0);

  // Park the pointer over where row 2 will appear.
  const cx = box!.x + box!.width / 2;
  const cy = box!.y + box!.height / 2;
  await page.mouse.move(cx, cy);

  // Reopen model picker via keyboard with cursor stationary over row 2.
  await page.keyboard.press(`${MOD}+Shift+KeyM`);
  await expect(pop).toBeVisible();

  // Active model (row 0) must remain highlighted; stationary pointer over row 2 must NOT hijack it.
  await expect(pop.locator('[data-model-idx="0"]')).toHaveClass(/kbd-active/);
  await expect(pop.locator('[data-model-idx="2"]')).not.toHaveClass(
    /kbd-active/,
  );

  await expect(row2).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

  // First ArrowDown moves focus from filter input onto row 0; second ArrowDown moves highlight to row 1;
  // stationary pointer over row 2 still must NOT hijack it.
  await page.keyboard.press("ArrowDown");
  await expect(pop.locator('[data-model-idx="0"]')).toHaveClass(/kbd-active/);
  await page.keyboard.press("ArrowDown");
  await expect(pop.locator('[data-model-idx="1"]')).toHaveClass(/kbd-active/);
  await expect(pop.locator('[data-model-idx="2"]')).not.toHaveClass(
    /kbd-active/,
  );

  await expect(row2).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

  // Actually moving the pointer over row 2 activates row 2.
  await page.mouse.move(cx + 6, cy);
  await expect(pop.locator('[data-model-idx="2"]')).toHaveClass(/kbd-active/);

  // ArrowUp moves back to row 1 and suppresses stationary hover again; Enter picks row 1.
  await page.keyboard.press("ArrowUp");
  await expect(pop.locator('[data-model-idx="1"]')).toHaveClass(/kbd-active/);
  await expect(row2).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await page.keyboard.press("Enter");
  await expect(pop).toHaveCount(0);

  const setModelCall = rpcCalls.find((r) => r.type === "set_model");
  expect(setModelCall?.model).toBe("openai/gpt-5.4");
});

test("composer @ completion ignores stationary cursor on open until pointer moves", async ({
  page,
}) => {
  await setupHarness(page);

  const editor = page.locator("[data-composer]");
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.type("@");

  const rows = page.locator(".suggestions .suggestion-row");
  await expect(rows.nth(2)).toBeVisible();
  const row2Box = await rows.nth(2).boundingBox();
  expect(row2Box).not.toBeNull();

  // Clear composer to close the suggestions popover.
  await page.keyboard.press("Backspace");
  await expect(rows).toHaveCount(0);

  // Park pointer where row 2 will appear.
  const cx = row2Box!.x + row2Box!.width / 2;
  const cy = row2Box!.y + row2Box!.height / 2;
  await page.mouse.move(cx, cy);

  // Reopen @ completion under stationary cursor.
  await page.keyboard.type("@");
  await expect(rows.nth(2)).toBeVisible();

  // Row 0 must remain active, not row 2 under the resting cursor.
  await expect(rows.nth(0)).toHaveClass(/active/);
  await expect(rows.nth(2)).not.toHaveClass(/active/);

  // Real pointer movement over row 2 activates row 2.
  await page.mouse.move(cx + 6, cy);
  await expect(rows.nth(2)).toHaveClass(/active/);

  // ArrowUp returns to row 1 and ignores stationary cursor.
  await page.keyboard.press("ArrowUp");
  await expect(rows.nth(1)).toHaveClass(/active/);
  await expect(rows.nth(2)).not.toHaveClass(/active/);
});

test("project picker and Select dropdown ignore stationary cursor on open until pointer moves", async ({
  page,
}) => {
  await setupHarness(page);

  // Open project picker once to measure the 3rd project row.
  await page.keyboard.press(`${MOD}+KeyP`);
  const projectRows = page.locator(".modal .project-result");
  await expect(projectRows.nth(2)).toBeVisible();
  const row2Box = await projectRows.nth(2).boundingBox();
  expect(row2Box).not.toBeNull();
  await page.keyboard.press("Escape");
  await expect(projectRows).toHaveCount(0);

  // Park pointer over row 2's position and reopen project picker.
  const cx = row2Box!.x + row2Box!.width / 2;
  const cy = row2Box!.y + row2Box!.height / 2;
  await page.mouse.move(cx, cy);
  await page.keyboard.press(`${MOD}+KeyP`);
  await expect(projectRows.nth(2)).toBeVisible();

  // Initial row 0 stays highlighted, not row 2 under the stationary pointer.
  await expect(projectRows.nth(0)).toHaveAttribute("data-kbd-focus", "true");
  await expect(projectRows.nth(2)).not.toHaveAttribute("data-kbd-focus", "true");

  // Moving the pointer activates row 2.
  await page.mouse.move(cx + 6, cy);
  await expect(projectRows.nth(2)).toHaveAttribute("data-kbd-focus", "true");

  // ArrowUp moves highlight to row 1 without stationary pointer stealing it back.
  await page.keyboard.press("ArrowUp");
  await expect(projectRows.nth(1)).toHaveAttribute("data-kbd-focus", "true");

  // Now verify Select dropdown ([data-host-select]) in the same modal.
  const hostSelect = page.locator("[data-host-select]");
  await hostSelect.click();
  const menu = page.locator("[data-pt-select-menu]");
  await expect(menu).toBeVisible();
  const opt1 = menu.locator('[data-select-idx="1"]');
  await expect(opt1).toBeVisible();
  const opt1Box = await opt1.boundingBox();
  expect(opt1Box).not.toBeNull();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  // Park pointer over option 1's position and reopen via keyboard on trigger.
  const ox = opt1Box!.x + opt1Box!.width / 2;
  const oy = opt1Box!.y + opt1Box!.height / 2;
  await page.mouse.move(ox, oy);
  await hostSelect.press("Space");
  await expect(menu).toBeVisible();

  // Option 0 ("This Mac") stays active until the pointer genuinely moves.
  await expect(menu.locator('[data-select-idx="0"]')).toHaveAttribute(
    "data-kbd-focus",
    "true",
  );
  await expect(menu.locator('[data-select-idx="1"]')).not.toHaveAttribute(
    "data-kbd-focus",
    "true",
  );

  await expect(opt1).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

  // Real pointer movement over option 1 activates option 1.
  await page.mouse.move(ox + 6, oy);
  await expect(menu.locator('[data-select-idx="1"]')).toHaveAttribute(
    "data-kbd-focus",
    "true",
  );
});

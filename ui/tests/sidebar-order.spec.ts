import { expect, test, type Page } from "@playwright/test";

async function setup(page: Page) {
  const session = (
    id: string,
    time: number,
    starred = false,
    project = "alpha",
  ) => ({
    session_key: "local:" + id,
    host_id: "local",
    session_id: id,
    title: id,
    project_name: project,
    project_path: "/tmp/" + project,
    activity: {},
    lifecycle: "live",
    starred,
    last_user_prompt_at_ms: time,
    last_active_at_ms: 100 - time,
  });
  const sessions = [
    session("old", 1),
    session("other", 5, true, "Beta"),
    session("one", 3, true),
    session("two", 4, true),
    session("recent", 2),
  ];
  const preferences = {
    pinned_projects: ["ssh:mini:/srv/empty", "local:/tmp/zero"],
    pinned_session_order: ["local:one", "local:two", "local:other"],
  };
  let refresh!: () => void;
  let acknowledge: (() => void) | undefined;
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    refresh = () =>
      ws.send(
        JSON.stringify({
          event: { type: "sessions_updated", sessions, archived_recent: [] },
        }),
      );
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      if (!req) return;
      const reply = (data: unknown) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap")
        return reply({
          sessions,
          archived_recent: [],
          slash_commands: [],
          hosts: [
            {
              host_id: "ssh:mini",
              label: "mini",
              connection_state: "connected",
              is_local: false,
            },
          ],
          client_store: { preferences, prompt_drafts: {}, draft_sessions: [] },
        });
      if (req.type === "subscribe_session")
        return reply({
          session_key: req.session_key,
          header: {
            title: req.session_key,
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: {
            jobs: [],
            todos: [],
            surfaces: [],
            flags: [],
            artifacts: [],
          },
          queued_inputs: [],
          fyi_updates: [],
        });
      if (req.type === "save_preferences")
        Object.assign(preferences, req.preferences);
      if (req.type === "toggle_star") {
        const target = sessions.find((s) => s.session_key === req.session_key);
        if (target) target.starred = !target.starred;
        return reply({ starred: !!target?.starred });
      }
      if (req.type === "send_prompt") {
        acknowledge = () =>
          reply({
            client_draft_id: req.client_draft_id,
            disposition: "accepted",
          });
        return;
      }
      reply({ applied: true });
    });
  });
  await page.goto("/?pt_token=test");
  const rows = page.locator(".sidebar [data-session-id]");
  await expect(rows).toHaveCount(5);
  return {
    sessions,
    preferences,
    refresh: () => refresh(),
    ack: () => acknowledge,
    rows,
    projects: () =>
      page
        .locator("[data-project-group]")
        .evaluateAll((els) =>
          els.map((el) => el.getAttribute("data-project-group")),
        ),
    ids: () =>
      rows.evaluateAll((els) =>
        els.map((el) =>
          el.getAttribute("data-session-id")?.replace(/^local:/, ""),
        ),
      ),
  };
}

test("last prompt, pending send, completion, rename, drafts and keyboard order", async ({
  page,
}) => {
  const h = await setup(page);
  expect(await h.ids()).toEqual(["one", "two", "recent", "old", "other"]);
  await page.locator('[data-session-id="local:old"] > button.fill').click();
  const composer = page.locator("[data-composer]");
  await composer.fill("hello");
  await composer.press("Enter");
  await expect.poll(() => !!h.ack()).toBe(true);
  expect(await h.ids()).toEqual(["one", "two", "old", "recent", "other"]);
  h.ack()!();
  h.sessions[0].last_user_prompt_at_ms = Date.now();
  Object.assign(h.sessions[4], {
    title: "Renamed",
    last_active_at_ms: Date.now() + 1000,
    activity: { unread_completion: true },
  });
  h.refresh();
  await expect(h.rows.nth(3)).toContainText("Renamed");
  expect(await h.ids()).toEqual(["one", "two", "old", "recent", "other"]);
  await page
    .locator('[data-project-group="local:/tmp/alpha"] [data-project-new]')
    .click();
  await expect(h.rows.nth(2)).toHaveAttribute("data-session-id", /^new:/);
  await composer.fill("draft");
  await page.keyboard.press("Meta+4");
  await expect(h.rows.nth(3)).toHaveClass(/chosen/);
});

test("drag within pinned areas, persist order and keep empty pins", async ({
  page,
}) => {
  const h = await setup(page);
  expect(await h.projects()).toEqual([
    ...h.preferences.pinned_projects,
    "local:/tmp/alpha",
    "local:/tmp/Beta",
  ]);
  const heads = page.locator("[data-project-group] button.project");
  await expect(heads.first()).toContainText("empty");
  await expect(page.locator(".project-host").first()).toContainText("mini");
  await heads.first().dragTo(heads.nth(1));
  await expect
    .poll(() => h.preferences.pinned_projects)
    .toEqual(["local:/tmp/zero", "ssh:mini:/srv/empty"]);
  const buttons = h.rows.locator("> button.fill");
  await buttons.first().dragTo(buttons.nth(4));
  await buttons.first().dragTo(buttons.nth(2));
  expect(await h.ids()).toEqual(["one", "two", "recent", "old", "other"]);
  await buttons.first().dragTo(buttons.nth(1));
  await expect
    .poll(() => h.preferences.pinned_session_order)
    .toEqual(["local:two", "local:one", "local:other"]);
  await page.reload();
  await expect(h.rows.first()).toHaveAttribute("data-session-id", "local:two");
  expect((await h.projects())[0]).toBe("local:/tmp/zero");
  h.sessions.splice(1, 1);
  h.refresh();
  await expect
    .poll(h.projects)
    .toEqual([...h.preferences.pinned_projects, "local:/tmp/alpha"]);
  await page
    .locator('[data-project-group="local:/tmp/zero"] [data-project-new]')
    .click();
  await expect(h.rows.first()).toHaveAttribute("data-session-id", /^new:/);
});

test("keyboard-only Move up and Move down reorder pinned projects and starred sessions with focus retention", async ({
  page,
}) => {
  const h = await setup(page);

  async function selectMenuItemByKeyboard(
    menuSelector: string,
    itemSelector: string,
  ) {
    const menu = page.locator(menuSelector);
    await expect(menu).toBeVisible();
    const target = menu.locator(itemSelector);
    await expect(target).toBeVisible();
    await expect(target).toBeEnabled();
    for (let i = 0; i < 16; i += 1) {
      if (await target.evaluate((el) => document.activeElement === el)) {
        await page.keyboard.press("Enter");
        await expect(menu).toHaveCount(0);
        return;
      }
      await page.keyboard.press("ArrowDown");
    }
    throw new Error(`Could not reach ${itemSelector} via ArrowDown`);
  }

  // 1. Pinned project keyboard reorder: Move down from top boundary, then Move up from bottom boundary.
  const emptyProjMenuBtn = page.locator(
    '[data-project-group="ssh:mini:/srv/empty"] button[aria-haspopup="menu"]',
  );
  await emptyProjMenuBtn.focus();
  await page.keyboard.press("Enter");
  const projMenu = page.locator("[data-project-context-menu]");
  await expect(projMenu).toBeVisible();
  await expect(projMenu.locator("[data-move-project-up]")).toBeDisabled();
  await expect(projMenu.locator("[data-move-project-down]")).toBeEnabled();

  await selectMenuItemByKeyboard(
    "[data-project-context-menu]",
    "[data-move-project-down]",
  );
  await expect
    .poll(() => h.preferences.pinned_projects)
    .toEqual(["local:/tmp/zero", "ssh:mini:/srv/empty"]);
  expect((await h.projects()).slice(0, 2)).toEqual([
    "local:/tmp/zero",
    "ssh:mini:/srv/empty",
  ]);
  await expect(emptyProjMenuBtn).toBeFocused();

  // Reopen via Enter on the retained trigger: Move down is now disabled, Move up is enabled.
  await page.keyboard.press("Enter");
  await expect(projMenu).toBeVisible();
  await expect(projMenu.locator("[data-move-project-up]")).toBeEnabled();
  await expect(projMenu.locator("[data-move-project-down]")).toBeDisabled();
  await selectMenuItemByKeyboard(
    "[data-project-context-menu]",
    "[data-move-project-up]",
  );
  await expect
    .poll(() => h.preferences.pinned_projects)
    .toEqual(["ssh:mini:/srv/empty", "local:/tmp/zero"]);
  await expect(emptyProjMenuBtn).toBeFocused();

  // Move down once more so we can verify persistence across reload.
  await page.keyboard.press("Enter");
  await selectMenuItemByKeyboard(
    "[data-project-context-menu]",
    "[data-move-project-down]",
  );
  await expect
    .poll(() => h.preferences.pinned_projects)
    .toEqual(["local:/tmp/zero", "ssh:mini:/srv/empty"]);
  await expect(emptyProjMenuBtn).toBeFocused();

  // Unpinned projects do not offer Move up / Move down.
  const unpinnedProjMenuBtn = page.locator(
    '[data-project-group="local:/tmp/alpha"] button[aria-haspopup="menu"]',
  );
  await unpinnedProjMenuBtn.focus();
  await page.keyboard.press("Enter");
  await expect(projMenu).toBeVisible();
  await expect(projMenu.locator("[data-move-project-up]")).toHaveCount(0);
  await expect(projMenu.locator("[data-move-project-down]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(projMenu).toHaveCount(0);

  // 2. Starred session keyboard reorder via Shift+F10 on the sidebar row.
  const oneBtn = page.locator('.sidebar [data-session-id="local:one"] > button.fill');
  await oneBtn.focus();
  await page.keyboard.press("Shift+F10");
  const sessMenu = page.locator("[data-session-context-menu]");
  await expect(sessMenu).toBeVisible();
  await expect(sessMenu.locator("[data-ctx-move-pin-up]")).toBeDisabled();
  await expect(sessMenu.locator("[data-ctx-move-pin-down]")).toBeEnabled();

  await selectMenuItemByKeyboard(
    "[data-session-context-menu]",
    "[data-ctx-move-pin-down]",
  );
  await expect
    .poll(() => h.preferences.pinned_session_order)
    .toEqual(["local:two", "local:one", "local:other"]);
  expect(await h.ids()).toEqual(["two", "one", "recent", "old", "other"]);
  await expect(oneBtn).toBeFocused();

  // Reopen via Shift+F10 on the retained focused row: Move down is now disabled, Move up is enabled.
  await page.keyboard.press("Shift+F10");
  await expect(sessMenu).toBeVisible();
  await expect(sessMenu.locator("[data-ctx-move-pin-up]")).toBeEnabled();
  await expect(sessMenu.locator("[data-ctx-move-pin-down]")).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(sessMenu).toHaveCount(0);
  await expect(oneBtn).toBeFocused();

  // Persist both project and session keyboard reorders across reload.
  await page.reload();
  await expect(h.rows.first()).toHaveAttribute("data-session-id", "local:two");
  expect((await h.projects()).slice(0, 2)).toEqual([
    "local:/tmp/zero",
    "ssh:mini:/srv/empty",
  ]);
  expect(await h.ids()).toEqual(["two", "one", "recent", "old", "other"]);
});

test("starring and reordering visible stars preserve snoozed stars in place", async ({
  page,
}) => {
  const h = await setup(page);
  // Add a third starred session in alpha so alpha has [one, two, three] starred.
  h.sessions.push({
    session_key: "local:three",
    host_id: "local",
    session_id: "three",
    title: "three",
    project_name: "alpha",
    project_path: "/tmp/alpha",
    activity: {},
    lifecycle: "live",
    starred: true,
    last_user_prompt_at_ms: 0,
    last_active_at_ms: 100,
  });
  h.preferences.pinned_session_order = [
    "local:one",
    "local:two",
    "local:three",
    "local:other",
  ];
  h.refresh();
  await expect(h.rows).toHaveCount(6);
  // Reload so preferences.pinned_session_order is bootstrapped with all three stars.
  await page.reload();
  await expect(h.rows).toHaveCount(6);
  expect(await h.ids()).toEqual([
    "one",
    "two",
    "three",
    "recent",
    "old",
    "other",
  ]);

  // Snooze "two" (middle star).
  await page
    .locator('.sidebar [data-session-id="local:two"] > button.fill')
    .focus();
  await page.keyboard.press("Shift+F10");
  await page.locator("[data-ctx-snooze-1h]").click();
  await expect(
    page.locator('[data-snoozed-section] [data-session-id="local:two"]'),
  ).toBeVisible();

  // Snoozed starred session does not show Move up / Move down in its context menu.
  await page
    .locator('[data-snoozed-section] [data-session-id="local:two"] > button.fill')
    .focus();
  await page.keyboard.press("Shift+F10");
  const sessMenu = page.locator("[data-session-context-menu]");
  await expect(sessMenu).toBeVisible();
  await expect(sessMenu.locator("[data-ctx-move-pin-up]")).toHaveCount(0);
  await expect(sessMenu.locator("[data-ctx-move-pin-down]")).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Star "recent" while "two" is snoozed -> saves [recent, one, two, three, other] (two stays between one and three).
  await page.locator('[data-session-pin="local:recent"]').click();
  await expect
    .poll(() => h.preferences.pinned_session_order)
    .toEqual([
      "local:recent",
      "local:one",
      "local:two",
      "local:three",
      "local:other",
    ]);

  // Move "three" up among visible stars [recent, one, three] -> [recent, three, one],
  // preserving snoozed "two" in-place: [recent, three, two, one, other].
  const threeBtn = page.locator(
    '.sidebar [data-session-id="local:three"] > button.fill',
  );
  await threeBtn.focus();
  await page.keyboard.press("Shift+F10");
  await expect(sessMenu).toBeVisible();
  await sessMenu.locator("[data-ctx-move-pin-up]").click();
  await expect
    .poll(() => h.preferences.pinned_session_order)
    .toEqual([
      "local:recent",
      "local:three",
      "local:two",
      "local:one",
      "local:other",
    ]);

  // Unsnooze "two" and verify it reappears in its preserved slot between "three" and "one".
  await page.locator('[data-session-unsnooze="local:two"]').click({ force: true });
  await expect(page.locator("[data-snoozed-section]")).toHaveCount(0);
  expect(await h.ids()).toEqual([
    "recent",
    "three",
    "two",
    "one",
    "old",
    "other",
  ]);
});

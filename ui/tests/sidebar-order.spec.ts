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

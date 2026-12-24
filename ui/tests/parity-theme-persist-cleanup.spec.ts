import { test, expect } from "@playwright/test";

function makeSessionSummary() {
  return {
    session_key: "local:a",
    session_id: "a",
    host_id: "local",
    title: "Session A",
    project_name: "atlas",
    project_path: "/repo/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
    last_active_at_ms: 1_700_000_000_000,
  };
}

function makeView(autodrain: boolean) {
  return {
    session_key: "local:a",
    header: {
      title: "Session A",
      active_model: "Model",
      permission_monitor: "standard",
      active_facet: "execute",
      notification_autodrain: autodrain,
      notification_autodrain_known: true,
    },
    catalog: {
      models: [{ locator: "Model", provider: "test" }],
      facets: [{ name: "execute", description: "Execute" }],
      mcp_servers: [],
    },
    transcript: [
      {
        kind: "turn",
        turn_id: "t-1",
        prompt_id: "p-1",
        generation: 1,
        user_prompt: { text: "Hello" },
        pre_answer_prose: [],
        activity_groups: [],
        completion: { state: "completed_collapsed", duration_ms: 400 },
        final_answer_markdown: "Ready.",
      },
    ],
    interrogatives: [],
    attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
    queued_inputs: [],
    fyi_updates: [],
  };
}

test.describe("Theme persistence & Advanced switch parity regressions", () => {
  test("Notification autodrain in Advanced popover uses shared .pt-switch with role=switch", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    let autodrain = false;
    const autodrainCalls: boolean[] = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary()],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(autodrain));
        }
        if (req.type === "set_autodrain") {
          autodrain = Boolean(req.enabled);
          autodrainCalls.push(autodrain);
          reply({ notification_autodrain: autodrain });
          ws.send(
            JSON.stringify({
              event: {
                type: "session_header_updated",
                session_key: "local:a",
                header: makeView(autodrain).header,
              },
            }),
          );
          return;
        }
        if (req.type === "session_evidence") {
          return reply({ entries: [] });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Ready.")).toBeVisible();

    await page.locator("[data-session-title-actions]").click();
    await page.locator("[data-ctx-session-info]").click();
    const infoPane = page.locator("[data-session-info-pane]");
    await expect(infoPane).toBeVisible();
    await infoPane.locator("[data-session-advanced] > summary").click();

    // No raw checkbox inputs in Advanced section.
    await expect(infoPane.locator('input[type="checkbox"]')).toHaveCount(0);

    const sw = infoPane.getByRole("switch", { name: "Notification autodrain" });
    await expect(sw).toBeVisible();
    await expect(sw).toHaveClass(/\bpt-switch\b/);
    await expect(sw).toHaveAttribute("aria-checked", "false");

    await sw.click();
    await expect.poll(() => autodrainCalls).toEqual([true]);
    await expect(sw).toHaveAttribute("aria-checked", "true");
    await expect(sw).toHaveClass(/\bchecked\b/);

    await sw.click();
    await expect.poll(() => autodrainCalls).toEqual([true, false]);
    await expect(sw).toHaveAttribute("aria-checked", "false");
  });
});

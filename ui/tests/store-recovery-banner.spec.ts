import { test, expect } from "@playwright/test";

test.describe("Store corruption recovery warning banner (#6A)", () => {
  test("displays affected data and quarantine path from bootstrap and allows dismissing", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const warnings = [
      {
        affected_data: "client_store",
        message:
          "Client preferences and drafts (client-store.json) were corrupted and reset to defaults.",
        quarantine_path:
          "/tmp/polytome-state/client-store.corrupt-1735000000-abcd1234.json",
      },
      {
        affected_data: "sidebar_membership",
        message:
          "Sidebar session membership (sidebar-membership.json) was corrupted and reset to empty.",
        quarantine_path:
          "/tmp/polytome-state/sidebar-membership.corrupt-1735000000-ef567890.json",
      },
    ];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            app_mode: "headless_dev",
            polytoken_binary_version: "0.10.5",
            client_epoch: 1,
            hosts: [
              {
                host_id: "local",
                label: "local",
                is_local: true,
                connection_state: "connected",
              },
            ],
            sessions: [],
            archived_recent: [],
            themes: [],
            store_recovery_warnings: warnings,
            slash_commands: [],
            tui_actions: [],
            tools: [],
            client_store: {
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
              preferences: { keymap_overrides: {}, ssh_hosts: [] },
            },
          });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");

    const banner = page.locator("[data-store-recovery-banner]");
    await expect(banner).toBeVisible();

    const items = page.locator("[data-store-recovery-item]");
    await expect(items).toHaveCount(2);

    const first = items.nth(0);
    await expect(first).toContainText("client_store");
    await expect(first.locator("[data-store-recovery-path]")).toHaveText(
      warnings[0]!.quarantine_path,
    );

    const second = items.nth(1);
    await expect(second).toContainText("sidebar_membership");
    await expect(second.locator("[data-store-recovery-path]")).toHaveText(
      warnings[1]!.quarantine_path,
    );

    // Dismiss the first warning; the second remains visible.
    await first.locator("[data-store-recovery-dismiss]").click();
    await expect(items).toHaveCount(1);
    await expect(items.nth(0)).toContainText("sidebar_membership");

    // Dismiss the second warning; the banner stack disappears.
    await items.nth(0).locator("[data-store-recovery-dismiss]").click();
    await expect(banner).toHaveCount(0);
  });
});

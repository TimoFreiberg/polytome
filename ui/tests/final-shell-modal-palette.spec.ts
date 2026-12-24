import { test, expect, type Page } from "@playwright/test";

interface MockSession {
  session_key: string;
  session_id: string;
  host_id: string;
  title: string;
  project_name: string;
  project_path: string;
  activity: {
    turn_in_flight?: boolean;
    active_job_count?: number;
    active_service_count?: number;
    waiting_interrogative?: {
      interrogative_id: string;
      kind: string;
      summary: string;
    } | null;
    unread_completion?: boolean;
    unread_error?: boolean;
    discreet_error?: string | null;
  };
  archive_risk: { requires_double_confirm: boolean; at_risk_items: string[] };
  warm_cache: { state: string };
  lifecycle: string;
  last_active_at_ms: number;
}

function makeSession(
  id: string,
  title: string,
  overrides: Partial<MockSession> = {},
): MockSession {
  return {
    session_key: `local:${id}`,
    session_id: id,
    host_id: "local",
    title,
    project_name: "atlas",
    project_path: "/repo/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
    last_active_at_ms: 1_700_000_000_000,
    ...overrides,
  };
}

async function setupMockBridge(
  page: Page,
  sessions: MockSession[],
  options?: {
    searchWarnings?: string[];
    promptDrafts?: Record<string, unknown>;
  },
) {
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      if (!req || typeof req.type !== "string") return;
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        return reply({
          sessions,
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          client_store: {
            prompt_drafts: options?.promptDrafts ?? {},
          },
        });
      }
      if (req.type === "subscribe_session") {
        const s = sessions.find((x) => x.session_key === req.session_key);
        return reply({
          session_key: req.session_key,
          header: {
            title: s?.title ?? "Session",
            active_model: "Model",
            permission_monitor: "standard",
            active_facet: "execute",
          },
          catalog: {
            models: [{ locator: "Model", provider: "test" }],
            facets: [{ name: "execute", description: "Execute" }],
            mcp_servers: [],
          },
          transcript: [],
          interrogatives: [],
          attached: {
            jobs: [],
            todos: [],
            artifacts: [],
            surfaces: [],
          },
          fyi_updates: [],
        });
      }
      if (req.type === "list_history") {
        return reply({ entries: [] });
      }
      if (req.type === "search_conversations") {
        return reply({
          hits: [
            {
              session_key: sessions[0]?.session_key ?? "local:a",
              session_id: sessions[0]?.session_id ?? "a",
              host_id: "local",
              title: sessions[0]?.title ?? "Alpha",
              project_name: "atlas",
              snippet: `Matched ${req.query ?? ""}`,
              item_id: "item-1",
              role: "assistant",
              timestamp: "2026-01-01T00:00:00Z",
            },
          ],
          warnings: options?.searchWarnings ?? [],
        });
      }
      return reply({});
    });
  });
}

test.describe("Final shell / modal / palette council fixes", () => {
  test("unified Running classification across sidebar rows, filter menu, and CommandPalette", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMockBridge(page, [
      makeSession("idle", "Idle Live Daemon"),
      makeSession("svc", "Idle Service Host", {
        activity: { active_service_count: 1 },
        archive_risk: {
          requires_double_confirm: true,
          at_risk_items: ["1 active service"],
        },
      }),
      makeSession("turn", "Active Turn Session", {
        activity: { turn_in_flight: true },
        archive_risk: {
          requires_double_confirm: true,
          at_risk_items: ["active turn"],
        },
      }),
      makeSession("job", "Active Job Session", {
        activity: { active_job_count: 1 },
        archive_risk: {
          requires_double_confirm: true,
          at_risk_items: ["1 running job"],
        },
      }),
    ]);

    await page.goto("/?pt_token=test");
    await expect(page.locator('[data-session-id="local:idle"]')).toBeVisible();

    // Sidebar rows: only turn + job show spinning Working indicator.
    await expect(
      page.locator('[data-session-id="local:idle"] .state'),
    ).toHaveAttribute("aria-label", "Live");
    await expect(
      page.locator('[data-session-id="local:idle"] .state svg.spin'),
    ).toHaveCount(0);

    await expect(
      page.locator('[data-session-id="local:svc"] .state'),
    ).toHaveAttribute("aria-label", "Live");
    await expect(
      page.locator('[data-session-id="local:svc"] .state svg.spin'),
    ).toHaveCount(0);

    await expect(
      page.locator('[data-session-id="local:turn"] .state'),
    ).toHaveAttribute("aria-label", "Working");
    await expect(
      page.locator('[data-session-id="local:turn"] .state svg.spin'),
    ).toHaveCount(1);

    await expect(
      page.locator('[data-session-id="local:job"] .state'),
    ).toHaveAttribute("aria-label", "Working");
    await expect(
      page.locator('[data-session-id="local:job"] .state svg.spin'),
    ).toHaveCount(1);

    // Filter menu Running count is 2, and selecting Running shows only turn + job.
    await page.locator("[data-sidebar-filter-trigger]").click();
    await expect(page.locator('[data-filter-count="running"]')).toHaveText("2");
    await page.locator('[data-filter-option="running"]').click();
    const visibleIds = await page
      .locator("[data-session-id]")
      .evaluateAll((els) =>
        els.map((el) => el.getAttribute("data-session-id")),
      );
    expect(visibleIds).toEqual(["local:turn", "local:job"]);

    // CommandPalette agrees: only turn + job get the "Running" badge.
    await page.locator('button:has-text("Search")').first().click();
    const palette = page.locator("[data-command-palette]");
    await expect(palette).toBeVisible();

    await expect(
      palette.locator(
        '[data-palette-item="session:local:idle"] .palette-badge',
        { hasText: "Running" },
      ),
    ).toHaveCount(0);
    await expect(
      palette.locator(
        '[data-palette-item="session:local:svc"] .palette-badge',
        { hasText: "Running" },
      ),
    ).toHaveCount(0);
    await expect(
      palette.locator(
        '[data-palette-item="session:local:turn"] .palette-badge',
        { hasText: "Running" },
      ),
    ).toHaveCount(1);
    await expect(
      palette.locator(
        '[data-palette-item="session:local:job"] .palette-badge',
        { hasText: "Running" },
      ),
    ).toHaveCount(1);
  });

  test("snoozed rows preserve status/draft indicators and match filter counts", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMockBridge(
      page,
      [
        makeSession("run", "Snoozed Running", {
          activity: { turn_in_flight: true },
        }),
        makeSession("err", "Snoozed Failed", {
          activity: { discreet_error: "Build crashed" },
        }),
        makeSession("draft", "Snoozed Draft"),
        makeSession("idle", "Snoozed Idle"),
      ],
      {
        promptDrafts: {
          "local:draft": { parts: ["hello draft"], images: [] },
        },
      },
    );

    await page.goto("/?pt_token=test");
    await expect(page.locator('[data-session-id="local:run"]')).toBeVisible();

    for (const key of ["local:run", "local:err", "local:draft", "local:idle"]) {
      await page
        .locator(`[data-session-id="${key}"]`)
        .click({ button: "right" });
      await page.locator("[data-ctx-snooze-1h]").click();
    }

    const snoozed = page.locator("[data-snoozed-section]");
    await expect(snoozed).toBeVisible();

    // Running snoozed row shows spinner + Working label + snooze badge.
    const runRow = snoozed.locator('[data-session-id="local:run"]');
    await expect(runRow.locator(".state svg.spin")).toHaveCount(1);
    await expect(runRow.locator(".state")).toHaveAttribute(
      "aria-label",
      "Working",
    );
    await expect(runRow.locator("[data-snooze-badge]")).toBeVisible();

    // Failed snoozed row shows error icon + Error label + snooze badge.
    const errRow = snoozed.locator('[data-session-id="local:err"]');
    await expect(errRow.locator(".state svg.error")).toHaveCount(1);
    await expect(errRow.locator(".state")).toHaveAttribute(
      "aria-label",
      "Error",
    );

    // Draft snoozed row shows Clock (Snoozed) + draft pencil + snooze badge.
    const draftRow = snoozed.locator('[data-session-id="local:draft"]');
    await expect(draftRow.locator(".state")).toHaveAttribute(
      "aria-label",
      "Snoozed",
    );
    await expect(draftRow.locator("[data-draft-indicator]")).toBeVisible();
    await expect(draftRow.locator("[data-snooze-badge]")).toBeVisible();

    // Idle snoozed row shows Clock (Snoozed) and no draft pencil.
    const idleRow = snoozed.locator('[data-session-id="local:idle"]');
    await expect(idleRow.locator(".state")).toHaveAttribute(
      "aria-label",
      "Snoozed",
    );
    await expect(idleRow.locator("[data-draft-indicator]")).toHaveCount(0);

    // Filter counts include matching snoozed sessions.
    await page.locator("[data-sidebar-filter-trigger]").click();
    await expect(page.locator('[data-filter-count="all"]')).toHaveText("4");
    await expect(page.locator('[data-filter-count="running"]')).toHaveText("1");
    await expect(page.locator('[data-filter-count="failed"]')).toHaveText("1");
    await page.locator('[data-filter-option="running"]').click();
    await expect(snoozed.locator('[data-session-id="local:run"]')).toBeVisible();
    await expect(snoozed.locator("[data-session-id]")).toHaveCount(1);
  });

  test("Modal Tab scrolls focused shortcut rows into view in Settings", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 520 });
    await page.goto("/?demo");
    await page.locator('button[title="Settings"]').click();
    await page.locator('[data-settings-tab="Shortcuts"]').click();

    const pane = page.locator(".settings-pane.scroll");
    await expect(pane).toBeVisible();
    const searchInput = pane.locator("[data-shortcut-search]");
    await searchInput.focus();
    await expect(searchInput).toBeFocused();

    // Tab through enough shortcut rows to require scrolling the pane.
    for (let i = 0; i < 18; i += 1) {
      await page.keyboard.press("Tab");
    }

    const scrollCheck = await pane.evaluate((el) => {
      const active = document.activeElement as HTMLElement | null;
      if (!active) return { inPane: false, scrolled: false, visible: false };
      const paneRect = el.getBoundingClientRect();
      const activeRect = active.getBoundingClientRect();
      return {
        inPane: el.contains(active),
        scrolled: el.scrollTop > 0,
        visible:
          activeRect.top >= paneRect.top - 2 &&
          activeRect.bottom <= paneRect.bottom + 2,
      };
    });
    expect(scrollCheck.inPane).toBe(true);
    expect(scrollCheck.scrolled).toBe(true);
    expect(scrollCheck.visible).toBe(true);
  });

  test("both sidebar resize handles report live aria-valuenow at default, during drag, and after reset", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/?demo");
    await expect(page.locator(".sidebar")).toBeVisible();

    // Left sidebar resizer at default matches rendered width.
    const leftResizer = page.locator("[data-left-sidebar-resizer]");
    const defaultLeftWidth = await page
      .locator(".sidebar")
      .evaluate((el) => Math.round(el.getBoundingClientRect().width));
    await expect(leftResizer).toHaveAttribute(
      "aria-valuenow",
      String(defaultLeftWidth),
    );

    // Drag left resizer and verify aria-valuenow updates mid-drag (before pointerup).
    const leftBox = (await leftResizer.boundingBox())!;
    const startX = leftBox.x + leftBox.width / 2;
    const startY = leftBox.y + leftBox.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 60, startY, { steps: 4 });
    await page.waitForTimeout(50);
    const midDragLeftVal = Number(
      await leftResizer.getAttribute("aria-valuenow"),
    );
    expect(midDragLeftVal).toBeGreaterThan(defaultLeftWidth + 30);
    await page.mouse.up();

    // Double-click reset restores rendered default width in aria-valuenow.
    await leftResizer.dblclick();
    await expect(leftResizer).toHaveAttribute(
      "aria-valuenow",
      String(defaultLeftWidth),
    );

    // Open right sidebar in split layout.
    await page.locator("[data-toggle-drawer]").first().click();
    const rightResizer = page.locator("[data-workbench-resizer]");
    await expect(rightResizer).toBeVisible();

    const defaultRightWidth = await page
      .locator("[data-right-sidebar]")
      .evaluate((el) => Math.round(el.getBoundingClientRect().width));
    await expect(rightResizer).toHaveAttribute(
      "aria-valuenow",
      String(defaultRightWidth),
    );

    // Drag right resizer and verify aria-valuenow updates mid-drag.
    const rightBox = (await rightResizer.boundingBox())!;
    const rStartX = rightBox.x + rightBox.width / 2;
    const rStartY = rightBox.y + rightBox.height / 2;
    await page.mouse.move(rStartX, rStartY);
    await page.mouse.down();
    await page.mouse.move(rStartX - 70, rStartY, { steps: 4 });
    await page.waitForTimeout(50);
    const midDragRightVal = Number(
      await rightResizer.getAttribute("aria-valuenow"),
    );
    expect(midDragRightVal).toBeGreaterThan(defaultRightWidth + 30);
    await page.mouse.up();

    // Double-click reset restores live rendered width in aria-valuenow (not missing).
    await rightResizer.dblclick();
    await expect(rightResizer).toHaveAttribute(
      "aria-valuenow",
      String(defaultRightWidth),
    );
  });

  test("CommandPalette Tab from last section reaches warning Show details button", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMockBridge(page, [makeSession("a", "Alpha Session")], {
      searchWarnings: ["Index warning on /repo/atlas"],
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator('[data-session-id="local:a"]')).toBeVisible();

    await page.locator('button:has-text("Search")').first().click();
    const palette = page.locator("[data-command-palette]");
    const input = palette.locator("[data-palette-input]");
    await expect(input).toBeFocused();
    await input.fill("Alpha");

    const toggleBtn = palette.locator("[data-palette-warnings-toggle]");
    await expect(toggleBtn).toBeVisible();

    // Tab through sections until focus reaches the Show details button.
    let reached = false;
    for (let i = 0; i < 8; i += 1) {
      await page.keyboard.press("Tab");
      if (await toggleBtn.evaluate((el) => document.activeElement === el)) {
        reached = true;
        break;
      }
    }
    expect(reached).toBe(true);

    // Expanding warnings lets Tab reach the warning list, then wrap back to input.
    await page.keyboard.press("Enter");
    const warningsList = palette.locator("[data-palette-warnings-list]");
    await expect(warningsList).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(warningsList).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(input).toBeFocused();
  });

  test("Settings tabs wire aria-labelledby, omit unused appearance class, and select row has default cursor", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.goto("/?demo");
    await page.locator('button[title="Settings"]').click();

    const modal = page.locator(".modal.settings-modal");
    await expect(modal).toBeVisible();
    await expect(page.locator(".modal.appearance")).toHaveCount(0);

    const panel = modal.locator('[role="tabpanel"]');
    for (const [tabName, expectedId] of [
      ["Appearance", "settings-tab-appearance"],
      ["Notifications", "settings-tab-notifications"],
      ["Shortcuts", "settings-tab-shortcuts"],
      ["SSH Hosts", "settings-tab-ssh-hosts"],
    ] as const) {
      const tab = modal.locator(`[data-settings-tab="${tabName}"]`);
      await tab.click();
      await expect(tab).toHaveAttribute("id", expectedId);
      await expect(panel).toHaveAttribute("aria-labelledby", expectedId);
    }

    await modal.locator('[data-settings-tab="Notifications"]').click();
    const cursor = await modal
      .locator(".settings-select-row")
      .evaluate((el) => getComputedStyle(el).cursor);
    expect(cursor).not.toBe("pointer");
  });
});

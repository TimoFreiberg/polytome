import { test, expect, type Page } from "@playwright/test";

function isMacUserAgent(ua: string): boolean {
  return /Mac|iPhone|iPad|iPod/i.test(ua);
}

interface MockSession {
  session_key: string;
  session_id: string;
  host_id: string;
  title: string;
  project_name: string;
  project_path: string;
  activity: {
    unread_completion?: boolean;
    waiting?: boolean;
    busy?: boolean;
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
  initialSessions: MockSession[],
  options?: {
    transcript?: unknown[];
    todos?: Array<{
      id: string;
      title: string;
      status: string;
      depends_on: string[];
    }>;
  },
) {
  let sessions = initialSessions.map((s) => ({ ...s }));
  const rpcCalls: Array<{ type: string; [key: string]: unknown }> = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    const pushSessions = () => {
      ws.send(
        JSON.stringify({
          event: {
            type: "sessions_updated",
            sessions,
            archived_recent: [],
          },
        }),
      );
    };

    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      if (!req || typeof req.type !== "string") return;
      rpcCalls.push(req);

      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        return reply({
          sessions,
          archived_recent: [],
          slash_commands: [],
          hosts: [],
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
          transcript: options?.transcript ?? [],
          interrogatives: [],
          attached: {
            jobs: [],
            todos: options?.todos ?? [],
            surfaces: [],
            flags: [],
            artifacts: [],
          },
          queued_inputs: [],
          fyi_updates: [],
        });
      }
      if (req.type === "set_title") {
        sessions = sessions.map((s) =>
          s.session_key === req.session_key
            ? { ...s, title: String(req.title) }
            : s,
        );
        reply({ applied: true });
        pushSessions();
        return;
      }
      if (req.type === "archive_session") {
        sessions = sessions.filter((s) => s.session_key !== req.session_key);
        reply({
          status: "stopped",
          session_key: req.session_key,
        });
        pushSessions();
        return;
      }
      if (req.type === "hide_window") {
        return reply({ hidden: true });
      }
      if (req.type === "session_evidence") {
        return reply({ entries: [] });
      }
      if (req.type === "fs_list") {
        return reply({ rel_path: req.rel_path ?? "", entries: [] });
      }
      if (req.type === "fs_watch_start") {
        return reply({ watch_id: "w-1", stream_name: "fs:watch:w-1" });
      }
      return reply();
    });
  });

  return rpcCalls;
}

test.describe("Shell & CSS parity polish regressions", () => {
  test("inline rename commits on blur, cancels only on Escape, selects all text on focus, and suppresses row actions on ordinary and snoozed rows", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    const rpcCalls = await setupMockBridge(page, [
      makeSession("a", "Alpha Session"),
      makeSession("b", "Beta Session"),
    ]);

    await page.goto("/?pt_token=test");
    const alphaRow = page.locator('[data-session-id="local:a"]');
    const betaRow = page.locator('[data-session-id="local:b"]');
    await expect(alphaRow).toBeVisible();
    await expect(betaRow).toBeVisible();

    // 1. Ordinary row: double-click to start rename -> selects all text and hides pin/archive actions.
    await alphaRow.locator("button.fill").dblclick();
    await expect(alphaRow).toHaveClass(/\bis-renaming\b/);
    const renameInput = alphaRow.locator("[data-rename-session]");
    await expect(renameInput).toBeVisible();
    await expect(renameInput).toBeFocused();
    await expect(alphaRow.locator(".session-pin")).toHaveCount(0);
    await expect(alphaRow.locator(".archive")).toHaveCount(0);

    const selection = await renameInput.evaluate((el: HTMLInputElement) => ({
      start: el.selectionStart,
      end: el.selectionEnd,
      len: el.value.length,
    }));
    expect(selection.start).toBe(0);
    expect(selection.end).toBe(selection.len);
    expect(selection.len).toBe("Alpha Session".length);

    // Escape cancels without committing.
    await renameInput.fill("Cancelled Name");
    await renameInput.press("Escape");
    await expect(renameInput).toHaveCount(0);
    await expect(alphaRow).not.toHaveClass(/\bis-renaming\b/);
    await expect(alphaRow).toContainText("Alpha Session");
    expect(rpcCalls.filter((r) => r.type === "set_title")).toHaveLength(0);

    // Blur commits valid edits.
    await alphaRow.locator("button.fill").dblclick();
    await expect(renameInput).toBeVisible();
    await renameInput.fill("Alpha Committed On Blur");
    await renameInput.evaluate((el: HTMLInputElement) => el.blur());
    await expect(renameInput).toHaveCount(0);
    await expect(alphaRow).toContainText("Alpha Committed On Blur");
    expect(
      rpcCalls.filter(
        (r) =>
          r.type === "set_title" &&
          r.session_key === "local:a" &&
          r.title === "Alpha Committed On Blur",
      ),
    ).toHaveLength(1);

    // 2. Snoozed row: snooze Beta, then rename -> hides unsnooze & archive actions and commits on blur.
    await betaRow.click({ button: "right" });
    await page.locator("[data-ctx-snooze-1h]").click();
    const snoozedBeta = page.locator(
      '[data-snoozed-section] [data-session-id="local:b"]',
    );
    await expect(snoozedBeta).toBeVisible();

    await snoozedBeta.locator("button.fill").dblclick();
    await expect(snoozedBeta).toHaveClass(/\bis-renaming\b/);
    const snoozedInput = snoozedBeta.locator("[data-rename-session]");
    await expect(snoozedInput).toBeVisible();
    await expect(snoozedInput).toBeFocused();
    await expect(snoozedBeta.locator(".session-unsnooze")).toHaveCount(0);
    await expect(snoozedBeta.locator(".archive")).toHaveCount(0);

    await snoozedInput.fill("Beta Snoozed Renamed");
    await snoozedInput.evaluate((el: HTMLInputElement) => el.blur());
    await expect(snoozedInput).toHaveCount(0);
    await expect(snoozedBeta).toContainText("Beta Snoozed Renamed");
    expect(
      rpcCalls.filter(
        (r) =>
          r.type === "set_title" &&
          r.session_key === "local:b" &&
          r.title === "Beta Snoozed Renamed",
      ),
    ).toHaveLength(1);
  });

  test("left sidebar visibility persists across reload", async ({ page }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMockBridge(page, [makeSession("a", "Alpha Session")]);

    await page.goto("/?pt_token=test");
    await expect(page.locator("aside.sidebar")).toBeVisible();

    // Hide sidebar and reload -> remains hidden.
    await page.locator("[data-sidebar-toggle]").click();
    await expect(page.locator("aside.sidebar")).toHaveCount(0);
    await expect(page.locator(".shell")).toHaveAttribute(
      "data-sidebar-open",
      "false",
    );

    await page.reload();
    await expect(page.locator(".shell")).toHaveAttribute(
      "data-sidebar-open",
      "false",
    );
    await expect(page.locator("aside.sidebar")).toHaveCount(0);

    // Show sidebar again and reload -> remains open.
    await page.locator("[data-sidebar-toggle]").click();
    await expect(page.locator("aside.sidebar")).toBeVisible();
    await page.reload();
    await expect(page.locator(".shell")).toHaveAttribute(
      "data-sidebar-open",
      "true",
    );
    await expect(page.locator("aside.sidebar")).toBeVisible();
  });

  test("snoozed rows include working Archive button and filter counts match rendered snoozed sessions", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    const rpcCalls = await setupMockBridge(page, [
      makeSession("a", "Alpha Active"),
      makeSession("b", "Beta Unread", {
        lifecycle: "stopped",
        activity: { unread_completion: true },
      }),
      makeSession("c", "Gamma Unread", { activity: { unread_completion: true } }),
    ]);

    await page.goto("/?pt_token=test");
    await expect(page.locator('[data-session-id="local:b"]')).toBeVisible();

    // Before snoozing: all=3, unread=2.
    const filterTrigger = page.locator("[data-sidebar-filter-trigger]");
    await filterTrigger.click();
    await expect(page.locator('[data-filter-count="all"]')).toHaveText("3");
    await expect(page.locator('[data-filter-count="unread"]')).toHaveText("2");
    await page.keyboard.press("Escape");

    // Snooze Beta Unread.
    await page
      .locator('[data-session-id="local:b"]')
      .click({ button: "right" });
    await page.locator("[data-ctx-snooze-1h]").click();
    const snoozedRow = page.locator(
      '[data-snoozed-section] [data-session-id="local:b"]',
    );
    await expect(snoozedRow).toBeVisible();

    // Filter counts include the snoozed session because the filtered list renders matching snoozed rows: all=3, unread=2.
    await filterTrigger.click();
    await expect(page.locator('[data-filter-count="all"]')).toHaveText("3");
    await expect(page.locator('[data-filter-count="unread"]')).toHaveText("2");
    await page.keyboard.press("Escape");

    // Snoozed row has both Unsnooze and Archive buttons positioned without overlap.
    await snoozedRow.hover();
    const unsnoozeBtn = snoozedRow.locator(".session-unsnooze");
    const archiveBtn = snoozedRow.locator(".archive");
    await expect(unsnoozeBtn).toBeVisible();
    await expect(archiveBtn).toBeVisible();
    const uBox = (await unsnoozeBtn.boundingBox())!;
    const aBox = (await archiveBtn.boundingBox())!;
    expect(uBox.x + uBox.width).toBeLessThanOrEqual(aBox.x + 2);

    // Clicking Archive on the snoozed row archives it.
    await archiveBtn.click();
    await expect(snoozedRow).toHaveCount(0);
    expect(
      rpcCalls.filter(
        (r) => r.type === "archive_session" && r.session_key === "local:b",
      ),
    ).toHaveLength(1);
  });

  test("Cmd+W hides window via hide_window RPC when on an empty draft with no open tab", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    const rpcCalls = await setupMockBridge(page, [
      makeSession("a", "Alpha Live"),
    ]);

    await page.goto("/?pt_token=test");
    await expect(page.locator('[data-session-id="local:a"]')).toBeVisible();

    const ua = await page.evaluate(
      () => navigator.platform || navigator.userAgent,
    );
    const closeChord = isMacUserAgent(ua) ? "Meta+KeyW" : "Control+KeyW";

    // First Cmd+W navigates from live session to draft (does not hide window).
    await page.keyboard.press(closeChord);
    await expect(page.locator(".session.chosen")).toContainText(
      "New conversation",
    );
    expect(rpcCalls.filter((r) => r.type === "hide_window")).toHaveLength(0);

    // Second Cmd+W on empty draft with no open tab sends hide_window RPC.
    await page.keyboard.press(closeChord);
    await expect
      .poll(() => rpcCalls.filter((r) => r.type === "hide_window").length)
      .toBe(1);
  });

  test("Sidebar, Back, Forward, and Font-size tooltips use live shortcut labels and zoom shortcuts work while Settings is open", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMockBridge(page, [makeSession("a", "Alpha Session")]);

    await page.goto("/?pt_token=test");
    await expect(page.locator('[data-session-id="local:a"]')).toBeVisible();

    const ua = await page.evaluate(
      () => navigator.platform || navigator.userAgent,
    );
    const isMac = isMacUserAgent(ua);
    const modGlyph = isMac ? "⌘" : "⌃";
    const modKey = isMac ? "Meta" : "Control";

    // Topbar buttons include live shortcut labels.
    await expect(page.locator("[data-sidebar-toggle]")).toHaveAttribute(
      "title",
      `Hide sidebar (${modGlyph}B)`,
    );
    await expect(page.locator("[data-nav-back]")).toHaveAttribute(
      "title",
      `Back (${modGlyph}[)`,
    );
    await expect(page.locator("[data-nav-forward]")).toHaveAttribute(
      "title",
      `Forward (${modGlyph}])`,
    );

    // Open Settings -> Appearance.
    await page.keyboard.press(`${modKey}+Comma`);
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await expect(dialog).toBeVisible();

    await expect(dialog.locator("[data-font-size-dec]")).toHaveAttribute(
      "title",
      `Decrease font size (${modGlyph}-)`,
    );
    await expect(dialog.locator("[data-font-size-inc]")).toHaveAttribute(
      "title",
      `Increase font size (${modGlyph}=)`,
    );

    // Zoom shortcuts work while Settings is open.
    await expect(dialog.locator("[data-font-size-value]")).toHaveText("14px");
    await page.keyboard.press(`${modKey}+Equal`);
    await expect(dialog.locator("[data-font-size-value]")).toHaveText("15px");
    await expect(dialog.locator("[data-font-size-reset]")).toHaveAttribute(
      "title",
      `Reset font size (${modGlyph}0)`,
    );

    await page.keyboard.press(`${modKey}+Minus`);
    await expect(dialog.locator("[data-font-size-value]")).toHaveText("14px");

    await page.keyboard.press(`${modKey}+Equal`);
    await page.keyboard.press(`${modKey}+Equal`);
    await expect(dialog.locator("[data-font-size-value]")).toHaveText("16px");
    await page.keyboard.press(`${modKey}+Digit0`);
    await expect(dialog.locator("[data-font-size-value]")).toHaveText("14px");

    // Rebind zoomIn and toggleSidebar -> tooltips update live and rebound zoomIn works in Settings.
    await dialog.locator('[data-settings-tab="Shortcuts"]').click();
    await dialog.locator('[data-command-id="toggleSidebar"]').click();
    await page.keyboard.press(`${modKey}+Shift+KeyL`);
    await expect(page.locator("[data-sidebar-toggle]")).toHaveAttribute(
      "title",
      `Hide sidebar (${modGlyph}⇧L)`,
    );

    await dialog.locator('[data-command-id="zoomIn"]').click();
    await page.keyboard.press(`${modKey}+Shift+KeyI`);
    await dialog.locator('[data-settings-tab="Appearance"]').click();
    await expect(dialog.locator("[data-font-size-inc]")).toHaveAttribute(
      "title",
      `Increase font size (${modGlyph}⇧I)`,
    );

    // Rebound zoomIn shortcut works while Settings is open.
    await page.keyboard.press(`${modKey}+Shift+KeyI`);
    await expect(dialog.locator("[data-font-size-value]")).toHaveText("15px");
  });

  test("Zoom In/Out scales all UI chrome (transcript, composer pills, tabs, Overview, TodoBar, context menus, Settings) proportionally and resets cleanly on Zoom Reset", async ({
    page,
  }) => {
    await setupMockBridge(page, [makeSession("a", "Alpha Session")], {
      transcript: [
        {
          kind: "turn",
          turn_id: "turn-1",
          user_prompt: { text: "Check scaling" },
          pre_answer_prose: [],
          activity_groups: [],
          final_answer_markdown: "Scaled transcript message body.",
          completion: { state: "complete" },
        },
      ],
      todos: [
        {
          id: "todo-1",
          title: "Verify uniform UI zoom",
          status: "in_progress",
          depends_on: [],
        },
      ],
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator('[data-session-id="local:a"]')).toBeVisible();
    await page.locator('[data-session-id="local:a"]').click();
    await expect(page.locator("[data-composer]")).toBeVisible();

    const ua = await page.evaluate(
      () => navigator.platform || navigator.userAgent,
    );
    const modKey = isMacUserAgent(ua) ? "Meta" : "Control";

    // Open a Files tab in the right sidebar so .rs-tab-btn is rendered.
    await page.keyboard.press(`${modKey}+Shift+KeyE`);
    await expect(page.locator(".rs-tab-btn").first()).toBeVisible();

    const measureAll = async () => {
      // Measure main-view elements: transcript, composer pill, right-sidebar tab, TodoBar.
      const base = await page.evaluate(() => {
        const px = (sel: string) => {
          const el = document.querySelector<HTMLElement>(sel);
          return el ? parseFloat(getComputedStyle(el).fontSize) : NaN;
        };
        return {
          transcript: px(".answer-wrap"),
          composerPill: px(".foot-pill"),
          rsTab: px(".rs-tab-btn"),
          todoBar: px(".todo-bar-active"),
        };
      });

      // Open Overview popover and measure title.
      await page.locator("[data-overview-trigger]").click();
      await expect(page.locator(".overview-title")).toBeVisible();
      const overviewTitle = await page.evaluate(() =>
        parseFloat(
          getComputedStyle(document.querySelector(".overview-title")!).fontSize,
        ),
      );
      await page.locator("[data-overview-trigger]").click();
      await expect(page.locator(".overview-title")).toHaveCount(0);

      // Open session context menu and measure item font-size + viewport bounds.
      await page
        .locator('[data-session-id="local:a"]')
        .click({ button: "right" });
      const ctxItem = page.locator(".context-menu-item").first();
      await expect(ctxItem).toBeVisible();
      const ctxInfo = await page.evaluate(() => {
        const menu = document.querySelector<HTMLElement>(".context-menu")!;
        const item = document.querySelector<HTMLElement>(".context-menu-item")!;
        const r = menu.getBoundingClientRect();
        return {
          fontSize: parseFloat(getComputedStyle(item).fontSize),
          inViewport:
            r.left >= 0 &&
            r.top >= 0 &&
            r.right <= window.innerWidth + 1 &&
            r.bottom <= window.innerHeight + 1,
        };
      });
      expect(ctxInfo.inViewport).toBe(true);
      await page.keyboard.press("Escape");
      await expect(ctxItem).toHaveCount(0);

      // Open Settings modal and measure tab button + group head.
      await page.locator('button[title="Settings"]').click();
      await expect(page.locator(".settings-group-head").first()).toBeVisible();
      const settings = await page.evaluate(() => ({
        tab: parseFloat(
          getComputedStyle(
            document.querySelector(".settings-rail.settings-tabs button")!,
          ).fontSize,
        ),
        groupHead: parseFloat(
          getComputedStyle(document.querySelector(".settings-group-head")!)
            .fontSize,
        ),
      }));
      await page.keyboard.press("Escape");
      await expect(page.locator(".settings-group-head")).toHaveCount(0);

      return {
        ...base,
        overviewTitle,
        contextMenuItem: ctxInfo.fontSize,
        settingsTab: settings.tab,
        settingsGroupHead: settings.groupHead,
      };
    };

    const at14 = await measureAll();

    // Zoom in 7 steps: 14px -> 21px (exact 1.5x scale).
    for (let i = 0; i < 7; i++) {
      await page.keyboard.press(`${modKey}+Equal`);
    }
    const at21 = await measureAll();

    for (const key of Object.keys(at14) as Array<keyof typeof at14>) {
      expect(at14[key], `${key} baseline`).toBeGreaterThan(0);
      expect(at21[key] / at14[key], `${key} 1.5x ratio`).toBeCloseTo(1.5, 1);
    }

    // Zoom out 9 steps: 21px -> 12px (~0.857x of 14px).
    for (let i = 0; i < 9; i++) {
      await page.keyboard.press(`${modKey}+Minus`);
    }
    const at12 = await measureAll();
    for (const key of Object.keys(at14) as Array<keyof typeof at14>) {
      expect(at12[key], `${key} zoomed out < baseline`).toBeLessThan(at14[key]);
      expect(at12[key] / at14[key], `${key} 12/14 ratio`).toBeCloseTo(
        12 / 14,
        1,
      );
    }

    // Zoom Reset (⌘0 / Ctrl+0) restores exact baseline across every surface.
    await page.keyboard.press(`${modKey}+Digit0`);
    const afterReset = await measureAll();
    for (const key of Object.keys(at14) as Array<keyof typeof at14>) {
      expect(afterReset[key], `${key} after reset`).toBeCloseTo(at14[key], 2);
    }
  });

  test("RightSidebar toggle tooltips include live shortcut labels and update when rebound", async ({
    page,
  }) => {
    await setupMockBridge(page, [makeSession("a", "Alpha Session")]);

    await page.goto("/?pt_token=test");
    await expect(page.locator('[data-session-id="local:a"]')).toBeVisible();
    await page.locator('[data-session-id="local:a"]').click();
    await expect(page.locator("[data-composer]")).toBeVisible();

    const ua = await page.evaluate(
      () => navigator.platform || navigator.userAgent,
    );
    const mac = isMacUserAgent(ua);
    const modKey = mac ? "Meta" : "Control";
    const modGlyph = mac ? "⌘" : "Ctrl+";
    const shiftGlyph = mac ? "⇧" : "Shift+";

    // Expand right sidebar first (it starts collapsed by default).
    const expandDrawer = page.locator(".wb-drawer-toggle[data-toggle-drawer]");
    if (await expandDrawer.isVisible()) {
      await expandDrawer.click();
    }
    const closeBtn = page.locator("[data-right-sidebar-close]");
    const zoomBtn = page.locator("[data-right-sidebar-zoom]");
    await expect(closeBtn).toBeVisible();
    await expect(zoomBtn).toBeVisible();

    // Default toggleDrawer binding is included in Collapse right sidebar tooltip.
    await expect(closeBtn).toHaveAttribute(
      "title",
      `Collapse right sidebar (${modGlyph}${shiftGlyph}B)`,
    );
    // Default zoom binding is unbound, so no trailing shortcut yet.
    await expect(zoomBtn).toHaveAttribute("title", "Maximize right sidebar");

    // Rebind both toggleDrawer and zoom in Settings -> Shortcuts and verify live tooltip updates.
    await page.locator('button[title="Settings"]').click();
    const dialog = page.locator('[role="dialog"]');
    await dialog.locator('[data-settings-tab="Shortcuts"]').click();

    await dialog.locator('[data-command-id="toggleDrawer"]').click();
    await page.keyboard.press(`${modKey}+Shift+KeyD`);
    await expect(closeBtn).toHaveAttribute(
      "title",
      `Collapse right sidebar (${modGlyph}${shiftGlyph}D)`,
    );

    await dialog.locator('[data-command-id="zoom"]').click();
    await page.keyboard.press(`${modKey}+Shift+KeyZ`);
    await expect(zoomBtn).toHaveAttribute(
      "title",
      `Maximize right sidebar (${modGlyph}${shiftGlyph}Z)`,
    );

    await page.keyboard.press("Escape");
    await zoomBtn.click();
    await page.mouse.move(0, 0);
    await expect(zoomBtn).toHaveAttribute(
      "title",
      `Restore split view (${modGlyph}${shiftGlyph}Z)`,
    );
  });
});

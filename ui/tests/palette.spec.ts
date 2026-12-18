import { test, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const evidenceDir = process.env.PT_N1_EVIDENCE_DIR;

test.describe("N1 demo palette", () => {
  test.beforeEach(async ({ page }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/?demo");
    await expect(page.locator(".operator")).toContainText("startup");
  });

test("N1: unified Cmd+K palette groups sessions & A2 actions, fuzzy matches, executes, switches, restores focus, and keeps Cmd+P", async ({
  page: p,
}) => {
  const composer = p.locator("[data-composer]");
  await expect(composer).toBeVisible();

  // Put a draft in the composer to verify Escape preserves draft & restores focus.
  await composer.click();
  await composer.fill("Keep this draft intact");
  await expect(composer).toBeFocused();

  // 1. Cmd+K opens the unified palette with Sessions + Actions sections & A2 shortcut badges.
  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();
  await expect(p.getByRole("dialog", { name: "Search sessions" })).toBeVisible();

  const input = palette.getByRole("textbox", { name: "Search" });
  await expect(input).toBeFocused();

  const sessionsSection = palette.locator('[data-palette-section="sessions"]');
  const actionsSection = palette.locator('[data-palette-section="actions"]');
  await expect(sessionsSection).toBeVisible();
  await expect(actionsSection).toBeVisible();

  // Verify A2 shortcut badges are rendered from the command registry.
  await expect(
    actionsSection.locator('[data-command-id="toggleTerminal"] kbd'),
  ).toHaveText("⌘J");
  await expect(
    actionsSection.locator('[data-command-id="toggleSidebar"] kbd'),
  ).toHaveText("⌘\\");
  await expect(
    actionsSection.locator('[data-command-id="restoreArchived"] kbd'),
  ).toHaveText("⌘⇧T");

  // Gate V screenshot at normal desktop viewport (1340x870).
  if (evidenceDir) {
    await mkdir(evidenceDir, { recursive: true });
    await p.screenshot({ path: join(evidenceDir, "n1-normal.png") });
  }

  // 2. Fuzzy subsequence matching: "trm" matches "Toggle terminal" with ⌘J badge.
  await input.fill("trm");
  const terminalRow = actionsSection.locator('[data-command-id="toggleTerminal"]');
  await expect(terminalRow).toBeVisible();
  await expect(terminalRow.locator("kbd")).toHaveText("⌘J");

  // Exact/word-boundary prefix match: "term" ranks Toggle terminal first in Actions.
  await input.fill("term");
  await expect(sessionsSection).toHaveCount(0);
  await expect(
    actionsSection.locator(".palette-item").first(),
  ).toHaveAttribute("data-command-id", "toggleTerminal");

  // No-match query shows empty state cleanly.
  await input.fill("zzzz-no-such-match");
  await expect(palette.locator(".palette-empty")).toBeVisible();

  // 3. Escape closes the palette and restores focus to the composer with draft intact.
  await p.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("Keep this draft intact");

  // Even when opened via the sidebar trigger (focus was on button, not composer),
  // Escape still restores focus to the active session composer.
  await p.locator(".sidebar button", { hasText: "Search sessions" }).click();
  await expect(palette).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await expect(composer).toBeFocused();

  // 4. Keyboard navigation (ArrowDown / ArrowUp / Ctrl+N / Ctrl+P) across grouped items.
  await p.keyboard.press("Meta+KeyK");
  await expect(palette).toBeVisible();
  const firstId = await palette
    .locator(".palette-item")
    .nth(0)
    .getAttribute("data-palette-item");
  const secondId = await palette
    .locator(".palette-item")
    .nth(1)
    .getAttribute("data-palette-item");
  expect(firstId).toBeTruthy();
  expect(secondId).toBeTruthy();
  expect(secondId).not.toBe(firstId);

  await expect(
    palette.locator(`[data-palette-item="${firstId}"]`),
  ).toHaveAttribute("data-kbd-focus", "true");

  await p.keyboard.press("ArrowDown");
  await expect(
    palette.locator(`[data-palette-item="${secondId}"]`),
  ).toHaveAttribute("data-kbd-focus", "true");

  await p.keyboard.press("Control+p");
  await expect(
    palette.locator(`[data-palette-item="${firstId}"]`),
  ).toHaveAttribute("data-kbd-focus", "true");

  await p.keyboard.press("Control+n");
  await expect(
    palette.locator(`[data-palette-item="${secondId}"]`),
  ).toHaveAttribute("data-kbd-focus", "true");

  // 5. Pressing Enter on an Action executes it and closes the palette.
  await input.fill("Toggle sidebar");
  await expect(
    actionsSection.locator('[data-command-id="toggleSidebar"]'),
  ).toHaveAttribute("data-kbd-focus", "true");
  await p.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect(p.locator(".sidebar")).toHaveCount(0);

  // Restore sidebar via palette action too.
  await p.keyboard.press("Meta+KeyK");
  await expect(palette).toBeVisible();
  await input.fill("Toggle sidebar");
  await p.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect(p.locator(".sidebar")).toBeVisible();

  // Execute Appearance & theme action from palette.
  await p.keyboard.press("Meta+KeyK");
  await expect(palette).toBeVisible();
  await input.fill("preferences");
  await expect(
    actionsSection.locator('[data-command-id="appearance"]'),
  ).toBeVisible();
  await p.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect(p.getByRole("dialog", { name: "Appearance" })).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(p.getByRole("dialog", { name: "Appearance" })).toHaveCount(0);

  // 6. Pressing Enter on a Session switches to that session.
  await p.keyboard.press("Meta+KeyK");
  await expect(palette).toBeVisible();
  await input.fill("Preview");
  const previewRow = sessionsSection.locator(".palette-item", {
    hasText: "Preview server",
  });
  await expect(previewRow).toBeVisible();
  await expect(previewRow).toHaveAttribute("data-kbd-focus", "true");
  await p.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect(p.locator(".session.chosen")).toContainText("Preview server");

  // 7. Cmd+P still opens the Project Picker (not the unified palette).
  await p.keyboard.press("Meta+KeyP");
  await expect(p.getByRole("dialog", { name: "Open project" })).toBeVisible();
  await expect(palette).toHaveCount(0);
  await p.keyboard.press("Escape");
  await expect(p.getByRole("dialog", { name: "Open project" })).toHaveCount(0);

  // Gate V screenshot at narrow viewport (760x520).
  if (evidenceDir) {
    await p.setViewportSize({ width: 760, height: 520 });
    await p.keyboard.press("Meta+KeyK");
    await expect(palette).toBeVisible();
    await input.fill("toggle");
    await expect(actionsSection).toBeVisible();
    await p.screenshot({ path: join(evidenceDir, "n1-narrow.png") });
    await p.keyboard.press("Escape");
  }
});

  test("N1 regression: Enter on focused Close button closes palette without running highlighted action", async ({
    page: p,
  }) => {
    await expect(p.locator(".sidebar")).toBeVisible();

    await p.keyboard.press("Meta+KeyK");
    const palette = p.locator("[data-command-palette]");
    await expect(palette).toBeVisible();

    const input = palette.getByRole("textbox", { name: "Search" });
    await input.fill("Toggle sidebar");
    await expect(
      palette.locator('[data-command-id="toggleSidebar"]'),
    ).toHaveAttribute("data-kbd-focus", "true");

    const closeBtn = palette.getByRole("button", { name: "Close" });
    await closeBtn.focus();
    await expect(closeBtn).toBeFocused();

    await p.keyboard.press("Enter");
    await expect(palette).toHaveCount(0);
    await expect(p.locator(".sidebar")).toBeVisible();
  });

  test("N1 regression: filtering after ArrowUp wrap scrolls active first result back into view", async ({
    page: p,
  }) => {
    await p.keyboard.press("Meta+KeyK");
    const palette = p.locator("[data-command-palette]");
    await expect(palette).toBeVisible();

    const input = palette.getByRole("textbox", { name: "Search" });
    const list = palette.locator("#palette-listbox");

    // Wrap to the last result so the list scrolls down.
    await p.keyboard.press("ArrowUp");
    await expect
      .poll(() => list.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0);

    // Filter the list; active index resets to 0 and scroll must reset to top.
    await input.fill("a");
    await expect
      .poll(() => list.evaluate((el) => el.scrollTop))
      .toBe(0);

    const active = palette.locator('.palette-item[data-kbd-focus="true"]');
    await expect(active).toBeVisible();

    const listBox = await list.boundingBox();
    const itemBox = await active.boundingBox();
    expect(listBox).not.toBeNull();
    expect(itemBox).not.toBeNull();
    expect(itemBox!.y).toBeGreaterThanOrEqual(listBox!.y - 1);
    expect(itemBox!.y + itemBox!.height).toBeLessThanOrEqual(
      listBox!.y + listBox!.height + 1,
    );
  });

  test("N1 regression: clicking non-interactive palette content keeps focus on search input for ArrowDown and Enter", async ({
    page: p,
  }) => {
    await expect(p.locator(".sidebar")).toBeVisible();

    await p.keyboard.press("Meta+KeyK");
    const palette = p.locator("[data-command-palette]");
    await expect(palette).toBeVisible();

    const input = palette.getByRole("textbox", { name: "Search" });
    await expect(input).toBeFocused();

    const firstId = await palette
      .locator(".palette-item")
      .nth(0)
      .getAttribute("data-palette-item");
    const secondId = await palette
      .locator(".palette-item")
      .nth(1)
      .getAttribute("data-palette-item");
    expect(firstId).toBeTruthy();
    expect(secondId).toBeTruthy();
    expect(secondId).not.toBe(firstId);

    const actionsHeading = palette
      .locator('[data-palette-section="actions"] .palette-section-head');
    await expect(actionsHeading).toBeVisible();

    // Clicking a section heading must keep focus on the search input (not document.body).
    await actionsHeading.click();
    await expect(input).toBeFocused();
    expect(await p.evaluate(() => document.activeElement?.tagName)).toBe("INPUT");

    // ArrowDown still advances selection cleanly.
    await p.keyboard.press("ArrowDown");
    await expect(
      palette.locator(`[data-palette-item="${secondId}"]`),
    ).toHaveAttribute("data-kbd-focus", "true");

    // Clicking footer hints also preserves input focus, and Enter still runs the active item.
    await input.fill("Toggle sidebar");
    await expect(
      palette.locator('[data-command-id="toggleSidebar"]'),
    ).toHaveAttribute("data-kbd-focus", "true");
    await palette.locator(".palette-foot").click();
    await expect(input).toBeFocused();

    await p.keyboard.press("Enter");
    await expect(palette).toHaveCount(0);
    await expect(p.locator(".sidebar")).toHaveCount(0);
  });

  test("N1 regression: Tab and Shift+Tab trap focus inside the palette dialog without leaking to composer", async ({
    page: p,
  }) => {
    const composer = p.locator("[data-composer]");
    await expect(composer).toBeVisible();
    await composer.click();
    await composer.fill("Keep this draft intact");
    await expect(composer).toBeFocused();

    await p.keyboard.press("Meta+KeyK");
    const palette = p.locator("[data-command-palette]");
    await expect(palette).toBeVisible();

    const input = palette.getByRole("textbox", { name: "Search" });
    const closeBtn = palette.getByRole("button", { name: "Close" });
    await expect(input).toBeFocused();

    // Shift+Tab from search input wraps to Close button, never escaping to the composer.
    await p.keyboard.press("Shift+Tab");
    await expect(closeBtn).toBeFocused();
    await expect(composer).not.toBeFocused();

    // Second Shift+Tab returns focus to the search input.
    await p.keyboard.press("Shift+Tab");
    await expect(input).toBeFocused();

    // Forward Tab also stays trapped within the dialog controls.
    await p.keyboard.press("Tab");
    await expect(closeBtn).toBeFocused();
    await p.keyboard.press("Tab");
    await expect(input).toBeFocused();

    // Typing goes to the palette search input and leaves the composer draft intact.
    await p.keyboard.type("trm");
    await expect(input).toHaveValue("trm");
    await expect(composer).toHaveValue("Keep this draft intact");
  });

  test("N1 regression: ArrowDown scrolling under a stationary pointer never hijacks selection back to hovered row", async ({
    page: p,
  }) => {
    await p.keyboard.press("Meta+KeyK");
    const palette = p.locator("[data-command-palette]");
    await expect(palette).toBeVisible();

    const list = palette.locator("#palette-listbox");
    const items = palette.locator(".palette-item");
    const itemIds = await items.evaluateAll((els) =>
      els.map((el) => el.getAttribute("data-palette-item") ?? ""),
    );
    expect(itemIds.length).toBeGreaterThan(10);

    const previewRow = palette.locator(".palette-item", {
      hasText: "Preview server",
    });
    await expect(previewRow).toBeVisible();
    const previewId = await previewRow.getAttribute("data-palette-item");
    expect(previewId).toBeTruthy();
    const startIdx = itemIds.indexOf(previewId!);
    expect(startIdx).toBeGreaterThanOrEqual(0);

    // Hover over a visible row and leave the pointer stationary there.
    await previewRow.hover();
    await expect(previewRow).toHaveAttribute("data-kbd-focus", "true");

    // Repeatedly press ArrowDown across the scroll boundary; every step must advance monotonically.
    let sawScroll = false;
    for (let step = 1; step <= 12; step += 1) {
      await p.keyboard.press("ArrowDown");
      const expectedId = itemIds[(startIdx + step) % itemIds.length]!;
      const active = palette.locator('.palette-item[data-kbd-focus="true"]');
      await expect(active).toHaveAttribute("data-palette-item", expectedId);
      const scrollTop = await list.evaluate((el) => el.scrollTop);
      if (scrollTop > 0) sawScroll = true;
    }
    expect(sawScroll).toBe(true);
  });

  test("N1 regression: ArrowDown scrolling under a stationary pointer over section heading never hijacks selection", async ({
    page: p,
  }) => {
    await p.keyboard.press("Meta+KeyK");
    const palette = p.locator("[data-command-palette]");
    await expect(palette).toBeVisible();

    const list = palette.locator("#palette-listbox");
    const items = palette.locator(".palette-item");
    const itemIds = await items.evaluateAll((els) =>
      els.map((el) => el.getAttribute("data-palette-item") ?? ""),
    );
    expect(itemIds.length).toBeGreaterThan(12);

    const actionsHeading = palette.locator(".palette-section-head", {
      hasText: "Actions",
    });
    await expect(actionsHeading).toBeVisible();

    // Hover over the Actions section heading and leave the pointer stationary there.
    await actionsHeading.hover();
    await expect(
      palette.locator(`[data-palette-item="${itemIds[0]}"]`),
    ).toHaveAttribute("data-kbd-focus", "true");

    // Press ArrowDown 12 times at ~100ms intervals so scroll settles after each step;
    // selection must advance monotonically by +1 through index 12 without jumping back.
    let sawScroll = false;
    for (let step = 1; step <= 12; step += 1) {
      await p.keyboard.press("ArrowDown");
      await p.waitForTimeout(100);
      const expectedId = itemIds[step]!;
      const active = palette.locator('.palette-item[data-kbd-focus="true"]');
      await expect(active).toHaveAttribute("data-palette-item", expectedId);
      const scrollTop = await list.evaluate((el) => el.scrollTop);
      if (scrollTop > 0) sawScroll = true;
    }
    expect(sawScroll).toBe(true);
  });
});

test("N1 regression: failed fetchHistory surfaces inspectable error notice while keeping live sessions and actions usable", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.setViewportSize({ width: 1340, height: 870 });

  const sessionA = {
    session_key: "local:a",
    session_id: "a",
    host_id: "local",
    title: "Alpha live session",
    project_name: "atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  };
  const sessionB = {
    session_key: "local:b",
    session_id: "b",
    host_id: "local",
    title: "Beta live session",
    project_name: "atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      if (req.type === "list_historical_sessions") {
        ws.send(
          JSON.stringify({
            id,
            res: {
              ok: false,
              error: {
                code: "history_unavailable",
                message: "index database locked",
              },
            },
          }),
        );
        return;
      }
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionA, sessionB],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          dev_ui_feedback_enabled: false,
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          header: {
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Alpha live session" })).toBeVisible();

  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();

  const historyError = palette.locator("[data-palette-history-error]");
  await expect(historyError).toBeVisible();
  await expect(historyError).toContainText("History unavailable:");
  await expect(historyError).toContainText("index database locked");

  // Live sessions and actions remain visible and usable.
  const sessionsSection = palette.locator('[data-palette-section="sessions"]');
  const actionsSection = palette.locator('[data-palette-section="actions"]');
  await expect(sessionsSection).toBeVisible();
  await expect(actionsSection).toBeVisible();
  await expect(
    actionsSection.locator('[data-command-id="toggleSidebar"]'),
  ).toBeVisible();

  // Switching to another live session via the palette still works.
  const input = palette.getByRole("textbox", { name: "Search" });
  await input.fill("Beta live");
  const betaRow = sessionsSection.locator(".palette-item", {
    hasText: "Beta live session",
  });
  await expect(betaRow).toBeVisible();
  await p.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect(p.locator(".session.chosen")).toContainText("Beta live session");
});

test("N1 regression: delayed historical sessions preserve explicitly selected action ID without drifting onto destructive action", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.setViewportSize({ width: 1340, height: 870 });

  const sessionA = {
    session_key: "local:a",
    session_id: "a",
    host_id: "local",
    title: "Alpha live session",
    project_name: "atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  };

  let archiveSessionCalls = 0;
  let releaseDelayedHistory: (() => void) | null = null;
  let markHistoryQueryArrived: (() => void) | null = null;
  const historyQueryArrived = new Promise<void>((resolve) => {
    markHistoryQueryArrived = resolve;
  });

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      if (req.type === "archive_session") {
        archiveSessionCalls += 1;
      }
      if (req.type === "list_historical_sessions") {
        if (req.query === "archive") {
          releaseDelayedHistory = () => {
            ws.send(
              JSON.stringify({
                id,
                res: {
                  ok: true,
                  data: {
                    entries: [
                      {
                        host_id: "local",
                        session_id: "hist-archive-1",
                        project_path: "/tmp/atlas",
                        project_name: "atlas",
                        title: "Archive cleanup audit",
                        starred: false,
                        last_active_at: "2026-12-18T12:00:00Z",
                        is_live: false,
                      },
                    ],
                  },
                },
              }),
            );
          };
          markHistoryQueryArrived?.();
          return;
        }
        ws.send(JSON.stringify({ id, res: { ok: true, data: { entries: [] } } }));
        return;
      }
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionA],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          dev_ui_feedback_enabled: false,
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          header: {
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Alpha live session" })).toBeVisible();

  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();

  const input = palette.getByRole("textbox", { name: "Search" });
  await input.fill("archive");

  // Wait for the debounced historical search RPC to be in flight.
  await historyQueryArrived;

  const sessionsSection = palette.locator('[data-palette-section="sessions"]');
  const actionsSection = palette.locator('[data-palette-section="actions"]');
  await expect(sessionsSection).toHaveCount(0);
  await expect(actionsSection).toBeVisible();

  const stopArchiveRow = actionsSection.locator('[data-command-id="archive"]');
  const restoreArchivedRow = actionsSection.locator(
    '[data-command-id="restoreArchived"]',
  );
  await expect(stopArchiveRow).toBeVisible();
  await expect(restoreArchivedRow).toBeVisible();

  // Navigate down twice from index 0 (archiveHistory) -> index 1 (archive) -> index 2 (restoreArchived).
  await p.keyboard.press("ArrowDown");
  await p.keyboard.press("ArrowDown");
  await expect(restoreArchivedRow).toHaveAttribute("aria-selected", "true");
  await expect(restoreArchivedRow).toHaveAttribute("data-kbd-focus", "true");
  await expect(stopArchiveRow).toHaveAttribute("aria-selected", "false");

  // Release the delayed historical session response, inserting a row in Sessions above Actions.
  expect(releaseDelayedHistory).not.toBeNull();
  releaseDelayedHistory!();

  const historyRow = sessionsSection.locator(
    '[data-palette-item="history:local:hist-archive-1"]',
  );
  await expect(historyRow).toBeVisible();

  // Selection must remain pinned to restoreArchived rather than drifting onto Stop & archive session.
  await expect(restoreArchivedRow).toHaveAttribute("aria-selected", "true");
  await expect(restoreArchivedRow).toHaveAttribute("data-kbd-focus", "true");
  await expect(stopArchiveRow).toHaveAttribute("aria-selected", "false");

  // Pressing Enter must execute restoreArchived, not archive_session.
  await p.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect(p.getByText("No recently archived sessions")).toBeVisible();
  expect(archiveSessionCalls).toBe(0);
  await expect(p.locator(".session", { hasText: "Alpha live session" })).toBeVisible();
});

test("N1 regression: ArrowDown after programmatic focus on a result button returns focus to input and runs the newly highlighted action on Enter", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.setViewportSize({ width: 1340, height: 870 });

  const sessionA = {
    session_key: "local:a",
    session_id: "a",
    host_id: "local",
    title: "Alpha live session",
    project_name: "atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  };

  let archiveSessionCalls = 0;

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      if (req.type === "archive_session") {
        archiveSessionCalls += 1;
      }
      if (req.type === "list_historical_sessions") {
        ws.send(JSON.stringify({ id, res: { ok: true, data: { entries: [] } } }));
        return;
      }
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionA],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          dev_ui_feedback_enabled: false,
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          header: {
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Alpha live session" })).toBeVisible();

  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();

  const input = palette.getByRole("textbox", { name: "Search" });
  await input.fill("archive");

  const actionsSection = palette.locator('[data-palette-section="actions"]');
  const stopArchiveRow = actionsSection.locator('[data-command-id="archive"]');
  const restoreArchivedRow = actionsSection.locator(
    '[data-command-id="restoreArchived"]',
  );
  await expect(stopArchiveRow).toBeVisible();
  await expect(restoreArchivedRow).toBeVisible();
  await expect(stopArchiveRow).toHaveAttribute("tabindex", "-1");

  // Programmatically focus the "Stop & archive session" option button.
  await stopArchiveRow.focus();
  await expect(stopArchiveRow).toBeFocused();
  await expect(stopArchiveRow).toHaveAttribute("aria-selected", "true");

  // ArrowDown moves selection to restoreArchived and returns DOM focus to the input.
  await p.keyboard.press("ArrowDown");
  await expect(input).toBeFocused();
  await expect(restoreArchivedRow).toHaveAttribute("aria-selected", "true");
  await expect(restoreArchivedRow).toHaveAttribute("data-kbd-focus", "true");
  await expect(stopArchiveRow).toHaveAttribute("aria-selected", "false");

  // Enter executes restoreArchived without opening an archive dialog or sending archive_session.
  await p.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect(p.getByText("No recently archived sessions")).toBeVisible();
  await expect(p.getByRole("dialog")).toHaveCount(0);
  expect(archiveSessionCalls).toBe(0);
});

test("N1 regression: hovering another action after programmatic focus on a result button runs the hovered action on Enter", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.setViewportSize({ width: 1340, height: 870 });

  const sessionA = {
    session_key: "local:a",
    session_id: "a",
    host_id: "local",
    title: "Alpha live session",
    project_name: "atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  };

  let archiveSessionCalls = 0;
  let markArchiveHistorySettled: (() => void) | null = null;
  const archiveHistorySettled = new Promise<void>((resolve) => {
    markArchiveHistorySettled = resolve;
  });

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      if (req.type === "archive_session") {
        archiveSessionCalls += 1;
      }
      if (req.type === "list_historical_sessions") {
        ws.send(JSON.stringify({ id, res: { ok: true, data: { entries: [] } } }));
        if (req.query === "archive") {
          markArchiveHistorySettled?.();
        }
        return;
      }
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionA],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          dev_ui_feedback_enabled: false,
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          header: {
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Alpha live session" })).toBeVisible();

  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();

  const input = palette.getByRole("textbox", { name: "Search" });
  await input.fill("archive");
  await archiveHistorySettled;

  const actionsSection = palette.locator('[data-palette-section="actions"]');
  const stopArchiveRow = actionsSection.locator('[data-command-id="archive"]');
  const restoreArchivedRow = actionsSection.locator(
    '[data-command-id="restoreArchived"]',
  );
  await expect(stopArchiveRow).toBeVisible();
  await expect(restoreArchivedRow).toBeVisible();

  // Programmatically focus "Stop & archive session", then hover "Restore recently archived session".
  await stopArchiveRow.focus();
  await expect(stopArchiveRow).toBeFocused();
  await expect(stopArchiveRow).toHaveAttribute("aria-selected", "true");

  await restoreArchivedRow.hover();
  await expect(input).toBeFocused();
  await expect(restoreArchivedRow).toHaveAttribute("aria-selected", "true");
  await expect(restoreArchivedRow).toHaveAttribute("data-kbd-focus", "true");
  await expect(stopArchiveRow).toHaveAttribute("aria-selected", "false");

  // Pressing Enter must run restoreArchived, not open archive confirmation or call archive_session.
  await p.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect(p.getByText("No recently archived sessions")).toBeVisible();
  await expect(p.getByRole("dialog")).toHaveCount(0);
  expect(archiveSessionCalls).toBe(0);
});

async function setupN2Mock(
  p: import("@playwright/test").Page,
  opts: {
    hostId?: string;
    catalog?:
      | { ok: true; entries: Array<{ rel_path: string; workspace?: string | null }> }
      | { ok: false; code: string; message: string };
  },
) {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.setViewportSize({ width: 1340, height: 870 });
  const hostId = opts.hostId ?? "local";
  const sessionA = {
    session_key: `${hostId}:a`,
    session_id: "a",
    host_id: hostId,
    remote_host_label: hostId === "local" ? null : hostId.replace(/^ssh:/, ""),
    title: "Alpha live session",
    project_name: "atlas",
    project_path: "/tmp/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  };
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const parsed = JSON.parse(String(m));
      const { req, id } = parsed;
      if (!req) return;
      if (req.type === "fs_catalog") {
        if (opts.catalog && !opts.catalog.ok) {
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code: opts.catalog.code, message: opts.catalog.message } },
            }),
          );
          return;
        }
        ws.send(
          JSON.stringify({
            id,
            res: { ok: true, data: { entries: opts.catalog?.entries ?? [], truncated: false } },
          }),
        );
        return;
      }
      if (req.type === "fs_read") {
        ws.send(
          JSON.stringify({
            id,
            res: {
              ok: true,
              data: {
                rel_path: req.rel_path,
                content: `# ${req.rel_path}\nhello world\n`,
                sha256: "abc123",
                size: 24,
                truncated: false,
              },
            },
          }),
        );
        return;
      }
      if (req.type === "list_historical_sessions") {
        ws.send(JSON.stringify({ id, res: { ok: true, data: { entries: [] } } }));
        return;
      }
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionA],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          dev_ui_feedback_enabled: false,
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          header: { active_model: "Model", permission_monitor: "ask", active_facet: "execute" },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Alpha live session" })).toBeVisible();
}

test("N2: Files section disambiguates workspaces, ranks recently opened first, and opens preview (Enter) vs pinned (Meta+Enter)", async ({
  page: p,
}) => {
  await setupN2Mock(p, {
    catalog: {
      ok: true,
      entries: [
        { rel_path: ".workspaces/a/notes.md", workspace: "a" },
        { rel_path: ".workspaces/b/notes.md", workspace: "b" },
        { rel_path: "README.md", workspace: null },
        { rel_path: "notes.md", workspace: null },
        { rel_path: "src/app.ts", workspace: null },
      ],
    },
  });

  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  const filesSection = palette.locator('[data-palette-section="files"]');
  await expect(filesSection).toBeVisible();

  // Search duplicate filename "notes.md": root and workspace copies are clearly disambiguated.
  const input = palette.getByRole("textbox", { name: "Search" });
  await input.fill("notes.md");
  const rootNotes = filesSection.locator('[data-file-path="notes.md"]');
  const wsANotes = filesSection.locator('[data-file-path=".workspaces/a/notes.md"]');
  await expect(rootNotes).toBeVisible();
  await expect(wsANotes).toBeVisible();
  await expect(rootNotes).toContainText("repo root");
  await expect(wsANotes.locator(".palette-badge", { hasText: ".workspaces/a" })).toBeVisible();

  // Repo root copy ranks first before any file is opened; Enter opens it as a preview tab.
  await expect(filesSection.locator(".palette-item").first()).toHaveAttribute("data-file-path", "notes.md");
  await p.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  const previewTab = p.locator('[data-tab-id="fs:notes.md"]');
  await expect(previewTab).toBeVisible();
  await expect(previewTab).toHaveAttribute("data-preview", "true");

  // Re-open palette, search workspace copy, and press Meta+Enter to open it directly as a pinned tab.
  await p.keyboard.press("Meta+KeyK");
  await expect(palette).toBeVisible();
  await input.fill(".workspaces/a notes");
  await expect(filesSection.locator(".palette-item").first()).toHaveAttribute(
    "data-file-path",
    ".workspaces/a/notes.md",
  );
  await p.keyboard.press("Meta+Enter");
  await expect(palette).toHaveCount(0);
  const pinnedTab = p.locator('[data-tab-id="fs:.workspaces/a/notes.md"]');
  await expect(pinnedTab).toBeVisible();
  await expect(pinnedTab).not.toHaveAttribute("data-preview", "true");
  await expect(previewTab).toBeVisible();

  // Re-open with empty query: recently opened files rank first in MRU order with Recent badge.
  await p.keyboard.press("Meta+KeyK");
  await expect(filesSection).toBeVisible();
  const orderedPaths = await filesSection
    .locator(".palette-item")
    .evaluateAll((els) => els.map((el) => el.getAttribute("data-file-path")));
  expect(orderedPaths.slice(0, 2)).toEqual([".workspaces/a/notes.md", "notes.md"]);
  await expect(
    filesSection.locator('[data-file-path=".workspaces/a/notes.md"] .palette-badge', { hasText: "Recent" }),
  ).toBeVisible();

  // Tied search query also prefers the most recently opened file.
  await input.fill("notes.md");
  await expect(filesSection.locator(".palette-item").first()).toHaveAttribute(
    "data-file-path",
    ".workspaces/a/notes.md",
  );
});

test("N2: SSH unsupported_remote skips Files cleanly while local fs_catalog errors surface non-blocking notice", async ({
  page: p,
}) => {
  await setupN2Mock(p, {
    hostId: "ssh:mini",
    catalog: { ok: false, code: "unsupported_remote", message: "Not available over SSH yet" },
  });
  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();
  await expect(palette.locator('[data-palette-section="sessions"]')).toBeVisible();
  await expect(palette.locator('[data-palette-section="actions"]')).toBeVisible();
  await expect(palette.locator('[data-palette-section="files"]')).toHaveCount(0);
  await expect(palette.locator("[data-palette-files-error]")).toHaveCount(0);

  await setupN2Mock(p, {
    hostId: "local",
    catalog: { ok: false, code: "io_error", message: "permission denied" },
  });
  await p.keyboard.press("Meta+KeyK");
  await expect(palette).toBeVisible();
  const filesErr = palette.locator("[data-palette-files-error]");
  await expect(filesErr).toContainText("Files unavailable:");
  await expect(filesErr).toContainText("permission denied");
  await expect(palette.locator('[data-palette-section="actions"]')).toBeVisible();
});

test("N2: 5,000-file catalog ranks and updates palette DOM in under 100ms", async ({
  page: p,
}) => {
  const entries: Array<{ rel_path: string; workspace?: string | null }> = [];
  for (let i = 0; i < 4998; i += 1) {
    const dir = `packages/mod_${String(i % 80).padStart(2, "0")}/sub_${i % 10}`;
    entries.push({ rel_path: `${dir}/file_${String(i).padStart(4, "0")}.ts`, workspace: null });
  }
  entries.push({ rel_path: "packages/mod_99/needle_target.ts", workspace: null });
  entries.push({ rel_path: ".workspaces/ws-7/packages/mod_99/needle_target.ts", workspace: "ws-7" });

  await setupN2Mock(p, { catalog: { ok: true, entries } });

  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  const filesSection = palette.locator('[data-palette-section="files"]');
  await expect(filesSection).toBeVisible();
  expect(await filesSection.locator(".palette-item").count()).toBeLessThanOrEqual(32);

  const timings = await p.evaluate(() => {
    const input = document.querySelector<HTMLInputElement>("[data-palette-input]")!;
    const run = (q: string) => {
      const t0 = performance.now();
      input.value = q;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const rows = Array.from(
        document.querySelectorAll<HTMLElement>('[data-palette-section="files"] .palette-item'),
      );
      const elapsed = performance.now() - t0;
      return {
        elapsed,
        count: rows.length,
        topPath: rows[0]?.getAttribute("data-file-path") ?? null,
      };
    };
    return [run("needle"), run("needle_target"), run("ws-7 needle_target")];
  });

  for (const res of timings) {
    expect(res.elapsed).toBeLessThan(100);
    expect(res.count).toBeGreaterThan(0);
    expect(res.count).toBeLessThanOrEqual(32);
  }
  expect(timings[1]!.topPath).toBe("packages/mod_99/needle_target.ts");
  expect(timings[2]!.topPath).toBe(".workspaces/ws-7/packages/mod_99/needle_target.ts");
});

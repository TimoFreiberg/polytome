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
  await expect(p.getByRole("dialog", { name: "Command palette" })).toBeVisible();

  const input = palette.getByRole("combobox", { name: "Search" });
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute("aria-controls", "palette-listbox");
  await expect(input).toHaveAttribute("aria-expanded", "true");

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
  ).toHaveText("⌘B");
  await expect(
    actionsSection.locator('[data-command-id="restoreArchived"] kbd'),
  ).toHaveText("⇧⌘T");

  for (const [query, command] of [
    ["session info", "mcpMenu"],
    ["font", "zoomReset"],
    ["stop & archive", "archive"],
  ]) {
    await input.fill(query);
    await expect(palette.locator('.palette-item[aria-selected="true"]')).toHaveAttribute("data-command-id", command);
  }
  await input.fill("");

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
  await expect(input).toHaveAttribute("aria-activedescendant", `palette-opt-${firstId}`);

  await p.keyboard.press("ArrowDown");
  await expect(
    palette.locator(`[data-palette-item="${secondId}"]`),
  ).toHaveAttribute("data-kbd-focus", "true");
  await expect(input).toHaveAttribute("aria-activedescendant", `palette-opt-${secondId}`);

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
    actionsSection.locator('[data-command-id="openAppearance"]'),
  ).toBeVisible();
  await p.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect(p.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(p.getByRole("dialog", { name: "Settings" })).toHaveCount(0);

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

    const input = palette.getByRole("combobox", { name: "Search" });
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

    const input = palette.getByRole("combobox", { name: "Search" });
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

    const input = palette.getByRole("combobox", { name: "Search" });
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

  test("N1 regression: Tab and Shift+Tab cycle palette sections and category tabs without focusing Close button or composer", async ({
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

    const input = palette.getByRole("combobox", { name: "Search" });
    const closeBtn = palette.getByRole("button", { name: "Close" });
    const allTab = palette
      .getByRole("tablist", { name: "Search categories" })
      .getByRole("tab", { name: "All" });
    await expect(input).toBeFocused();

    // Initially active item is in the first section (sessions).
    await expect(
      palette.locator('.palette-item[aria-selected="true"]'),
    ).toHaveAttribute("data-palette-kind", "sessions");

    // Forward Tab jumps selection to the Actions section while keeping focus on the search input.
    await p.keyboard.press("Tab");
    await expect(input).toBeFocused();
    await expect(closeBtn).not.toBeFocused();
    await expect(composer).not.toBeFocused();
    await expect(
      palette.locator('.palette-item[aria-selected="true"]'),
    ).toHaveAttribute("data-palette-kind", "actions");

    // Another Tab moves focus to the active category tab, and the next wraps back to input (Sessions).
    await p.keyboard.press("Tab");
    await expect(allTab).toBeFocused();
    await expect(closeBtn).not.toBeFocused();
    await expect(composer).not.toBeFocused();

    await p.keyboard.press("Tab");
    await expect(input).toBeFocused();
    await expect(closeBtn).not.toBeFocused();
    await expect(
      palette.locator('.palette-item[aria-selected="true"]'),
    ).toHaveAttribute("data-palette-kind", "sessions");

    // Shift+Tab moves to the active category tab, then back to input (Actions) without focusing Close or composer.
    await p.keyboard.press("Shift+Tab");
    await expect(allTab).toBeFocused();
    await expect(closeBtn).not.toBeFocused();
    await expect(composer).not.toBeFocused();

    await p.keyboard.press("Shift+Tab");
    await expect(input).toBeFocused();
    await expect(closeBtn).not.toBeFocused();
    await expect(composer).not.toBeFocused();
    await expect(
      palette.locator('.palette-item[aria-selected="true"]'),
    ).toHaveAttribute("data-palette-kind", "actions");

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
  const input = palette.getByRole("combobox", { name: "Search" });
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

  const input = palette.getByRole("combobox", { name: "Search" });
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

  const input = palette.getByRole("combobox", { name: "Search" });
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

  const input = palette.getByRole("combobox", { name: "Search" });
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
        { rel_path: ".workspaces/a/src/helper.ts", workspace: "a" },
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
  const input = palette.getByRole("combobox", { name: "Search" });
  await input.fill("notes.md");
  const rootNotes = filesSection.locator('[data-file-path="notes.md"]');
  const wsANotes = filesSection.locator('[data-file-path=".workspaces/a/notes.md"]');
  await expect(rootNotes).toBeVisible();
  await expect(wsANotes).toBeVisible();
  await expect(rootNotes).toContainText("repo root");
  await expect(wsANotes.locator(".palette-badge", { hasText: ".workspaces/a" })).toBeVisible();
  // Workspace-root files show workspace once in the badge and omit the duplicate subtitle.
  await expect(wsANotes.locator(".palette-item-sub")).toHaveCount(0);

  // Nested workspace files show only the additional subdirectory path in the subtitle.
  await input.fill("helper.ts");
  const wsAHelper = filesSection.locator('[data-file-path=".workspaces/a/src/helper.ts"]');
  await expect(wsAHelper).toBeVisible();
  await expect(wsAHelper.locator(".palette-badge", { hasText: ".workspaces/a" })).toBeVisible();
  await expect(wsAHelper.locator(".palette-item-sub")).toHaveText("src");
  await input.fill("notes.md");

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

test("REQ-126 regression: 40 search schema warnings stay bounded so input and results stay visible at 1340x870 and 760x520", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });

  const warnings = Array.from(
    { length: 40 },
    (_, i) =>
      `session future-${String(i + 1).padStart(2, "0")}: unsupported log format_version ${90 + i}`,
  );
  const sessionA = {
    session_key: "local:alpha",
    session_id: "alpha",
    host_id: "local",
    title: "Alpha live session",
    project_name: "atlas",
    project_path: "/repo/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      if (!req?.type) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionA],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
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
      } else if (req.type === "list_historical_sessions") {
        data = { sessions: [] };
      } else if (req.type === "fs_catalog") {
        data = { entries: [] };
      } else if (req.type === "search_conversations") {
        data = {
          hits: [
            {
              session_id: "alpha",
              session_key: "local:alpha",
              title: "Alpha live session",
              project_cwd: "/repo/atlas",
              turn_index: 0,
              prompt_id: "p-1",
              role: "user",
              snippet: "Inspect cobalt_warning_target telemetry pipeline",
              matched_text: "cobalt_warning_target",
            },
          ],
          warnings,
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  for (const vp of [
    { width: 1340, height: 870 },
    { width: 760, height: 520 },
  ]) {
    await p.setViewportSize(vp);
    await p.goto("/?pt_token=test");
    await expect(p.locator(".session", { hasText: "Alpha live session" })).toBeVisible();

    await p.keyboard.press("Meta+KeyK");
    const palette = p.locator("[data-command-palette]");
    await expect(palette).toBeVisible();

    const input = palette.locator("[data-palette-input]");
    await input.fill("cobalt_warning_target");

    const warningBanner = palette.locator("[data-palette-search-warning]");
    const toggleBtn = palette.locator("[data-palette-warnings-toggle]");
    const resultsList = palette.locator("#palette-listbox");
    const firstResult = palette.locator('[data-palette-section="text"] .palette-item').first();

    await expect(warningBanner).toBeVisible();
    await expect(warningBanner).toContainText("40 search indexing warnings");
    await expect(toggleBtn).toHaveText("Show details");
    await expect(palette.locator("[data-palette-warnings-list]")).toHaveCount(0);
    await expect(firstResult).toBeVisible();

    // Collapsed state: input, warning summary, and first result are all in viewport,
    // and results region height stays well above 120px.
    await expect(input).toBeInViewport();
    await expect(warningBanner).toBeInViewport();
    await expect(firstResult).toBeInViewport();
    const collapsedResultsBox = await resultsList.boundingBox();
    expect(collapsedResultsBox?.height ?? 0).toBeGreaterThan(120);

    // Expand diagnostics: list is bounded/scrollable, and input + summary + first result stay visible.
    await toggleBtn.click();
    await expect(toggleBtn).toHaveText("Hide");
    const warningList = palette.locator("[data-palette-warnings-list]");
    await expect(warningList).toBeVisible();
    await expect(warningList).toContainText("future-01");

    const listMetrics = await warningList.evaluate((el) => ({
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
    }));
    expect(listMetrics.clientHeight).toBeLessThanOrEqual(120);
    expect(listMetrics.scrollHeight).toBeGreaterThan(listMetrics.clientHeight);

    await expect(input).toBeInViewport();
    await expect(warningBanner).toBeInViewport();
    await expect(firstResult).toBeInViewport();
    const expandedResultsBox = await resultsList.boundingBox();
    expect(expandedResultsBox?.height ?? 0).toBeGreaterThan(120);
  }
});

test("REQ-126 regression: jumpToSearchHit matches host-qualified local session_key and never jumps to an SSH session sharing the bare ID", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.setViewportSize({ width: 1340, height: 870 });

  const resumeCalls: Array<{ host_id: string; session_id: string }> = [];
  const subscribedKeys: string[] = [];

  const sessionAlpha = {
    session_key: "local:alpha",
    session_id: "alpha",
    host_id: "local",
    title: "Alpha workspace",
    project_name: "atlas",
    project_path: "/repo/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  };
  const sessionSshShared = {
    session_key: "ssh:mini:shared-42",
    session_id: "shared-42",
    host_id: "ssh:mini",
    remote_host_label: "mini",
    title: "Remote SSH build",
    project_name: "atlas",
    project_path: "/remote/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  };
  const sessionLocalShared = {
    session_key: "local:shared-42",
    session_id: "shared-42",
    host_id: "local",
    title: "Archived local audit",
    project_name: "atlas",
    project_path: "/repo/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      if (!req?.type) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionAlpha, sessionSshShared],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        };
      } else if (req.type === "subscribe_session") {
        subscribedKeys.push(req.session_key);
        const isLocalShared = req.session_key === "local:shared-42";
        data = {
          session_key: req.session_key,
          header: { active_model: "Model", permission_monitor: "ask", active_facet: "execute" },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: isLocalShared
            ? [
                {
                  kind: "turn",
                  turn_id: "t-local-0",
                  prompt_id: "p-local-42",
                  user_prompt: { text: "Verify cobalt_shared_needle on local host" },
                  pre_answer_prose: [],
                  activity_groups: [],
                  final_answer_markdown: "Confirmed cobalt_shared_needle locally.",
                  completion: { state: "completed_collapsed", duration_ms: 400 },
                },
              ]
            : [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      } else if (req.type === "list_historical_sessions") {
        data = { sessions: [] };
      } else if (req.type === "fs_catalog") {
        data = { entries: [] };
      } else if (req.type === "search_conversations") {
        data = {
          hits: [
            {
              session_id: "shared-42",
              session_key: "local:shared-42",
              title: "Archived local audit",
              project_cwd: "/repo/atlas",
              turn_index: 0,
              prompt_id: "p-local-42",
              role: "user",
              snippet: "Verify cobalt_shared_needle on local host",
              matched_text: "cobalt_shared_needle",
            },
          ],
          warnings: [],
        };
      } else if (req.type === "resume_session") {
        resumeCalls.push({ host_id: req.host_id, session_id: req.session_id });
        data = { session: sessionLocalShared };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Alpha workspace" })).toBeVisible();
  await expect(p.locator(".session", { hasText: "Remote SSH build" })).toBeVisible();
  await expect(p.locator(".session.chosen")).toContainText("Alpha workspace");

  // 1. Local session is archived (not live), while SSH session shares bare id "shared-42".
  // Selecting the Text hit must resume & open local:shared-42, never ssh:mini:shared-42.
  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();
  await palette.locator("[data-palette-input]").fill("cobalt_shared_needle");
  const hitRow = palette.locator('[data-palette-section="text"] .palette-item').first();
  await expect(hitRow).toContainText("Archived local audit");
  await hitRow.click();

  await expect(palette).toHaveCount(0);
  expect(resumeCalls).toEqual([{ host_id: "local", session_id: "shared-42" }]);
  await expect(p.locator(".session.chosen")).toContainText("Archived local audit");
  await expect(p.locator(".session.chosen")).not.toContainText("Remote SSH build");
  await expect(
    p.locator('article[data-turn][data-search-highlight="true"].turn-search-highlight'),
  ).toBeVisible();
  expect(subscribedKeys).not.toContain("ssh:mini:shared-42");

  // 2. Now both ssh:mini:shared-42 and local:shared-42 are live.
  // Switch back to Alpha and select the search hit again: it must jump directly to local:shared-42
  // without re-resuming and without selecting ssh:mini:shared-42.
  await p.locator(".session", { hasText: "Alpha workspace" }).click();
  await expect(p.locator(".session.chosen")).toContainText("Alpha workspace");

  await p.keyboard.press("Meta+KeyK");
  await expect(palette).toBeVisible();
  await palette.locator("[data-palette-input]").fill("cobalt_shared_needle");
  await expect(hitRow).toContainText("Archived local audit");
  await hitRow.click();

  await expect(palette).toHaveCount(0);
  expect(resumeCalls).toHaveLength(1);
  await expect(p.locator(".session.chosen")).toContainText("Archived local audit");
  await expect(p.locator(".session.chosen")).not.toContainText("Remote SSH build");
  expect(subscribedKeys).not.toContain("ssh:mini:shared-42");
});

test("REQ-129 regression: single long search warning provides Show details toggle to inspect full wrapped text while keeping results visible", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });

  const longWarning =
    "Session future-single-99: unknown log format_version 99 encountered while parsing /Users/operator/workspace/polytoken-gui/data/sessions-v1/future-single-99/log.jsonl with unrecognized schema field telemetry_envelope_v99_diagnostic_payload_marker";
  const sessionA = {
    session_key: "local:alpha",
    session_id: "alpha",
    host_id: "local",
    title: "Alpha live session",
    project_name: "atlas",
    project_path: "/repo/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      if (!req?.type) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionA],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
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
      } else if (req.type === "list_historical_sessions") {
        data = { sessions: [] };
      } else if (req.type === "fs_catalog") {
        data = { entries: [] };
      } else if (req.type === "search_conversations") {
        data = {
          hits: [
            {
              session_id: "alpha",
              session_key: "local:alpha",
              title: "Alpha live session",
              project_cwd: "/repo/atlas",
              turn_index: 0,
              prompt_id: "p-1",
              role: "user",
              snippet: "Inspect cobalt_single_warning_target telemetry pipeline",
              matched_text: "cobalt_single_warning_target",
            },
          ],
          warnings: [longWarning],
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  for (const vp of [
    { width: 1340, height: 870 },
    { width: 760, height: 520 },
  ]) {
    await p.setViewportSize(vp);
    await p.goto("/?pt_token=test");
    await expect(p.locator(".session", { hasText: "Alpha live session" })).toBeVisible();

    await p.keyboard.press("Meta+KeyK");
    const palette = p.locator("[data-command-palette]");
    await expect(palette).toBeVisible();

    const input = palette.locator("[data-palette-input]");
    await input.fill("cobalt_single_warning_target");

    const warningBanner = palette.locator("[data-palette-search-warning]");
    const summaryText = palette.locator(".palette-warning-summary-text");
    const toggleBtn = palette.locator("[data-palette-warnings-toggle]");
    const resultsList = palette.locator("#palette-listbox");
    const firstResult = palette.locator('[data-palette-section="text"] .palette-item').first();

    await expect(warningBanner).toBeVisible();
    await expect(summaryText).toContainText("future-single-99");
    await expect(toggleBtn).toHaveText("Show details");
    await expect(palette.locator("[data-palette-warnings-list]")).toHaveCount(0);
    await expect(firstResult).toBeVisible();

    // Collapsed 1-line preview overflows horizontally (truncated), proving why the toggle is needed.
    const collapsedOverflow = await summaryText.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(collapsedOverflow.scrollWidth).toBeGreaterThan(collapsedOverflow.clientWidth);

    // Expanding reveals the full wrapped diagnostic text without horizontal clipping,
    // while keeping results visible in viewport.
    await toggleBtn.click();
    await expect(toggleBtn).toHaveText("Hide");
    const warningList = palette.locator("[data-palette-warnings-list]");
    await expect(warningList).toBeVisible();
    await expect(warningList).toContainText("telemetry_envelope_v99_diagnostic_payload_marker");

    const expandedMetrics = await warningList.evaluate((el) => ({
      clientHeight: el.clientHeight,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(expandedMetrics.clientHeight).toBeLessThanOrEqual(120);
    expect(expandedMetrics.scrollWidth).toBeLessThanOrEqual(expandedMetrics.clientWidth + 1);

    await expect(input).toBeInViewport();
    await expect(warningList).toBeInViewport();
    await expect(firstResult).toBeInViewport();
    const expandedResultsBox = await resultsList.boundingBox();
    expect(expandedResultsBox?.height ?? 0).toBeGreaterThan(120);
  }
});

test("REQ-132 regression: workbench bar stays single-row 44px with unclipped clickable launchers at 920x620 and 901x620 split widths", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });

  for (const vp of [
    { width: 920, height: 620 },
    { width: 901, height: 620 },
  ]) {
    await p.setViewportSize(vp);
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    // Open a pane to enter split mode above the 900px full-layout breakpoint.
    const header = p.locator(".workbench-bar");
    const launchers = p.locator(".wb-actions");
    await expect(header).toBeVisible();
    await expect(launchers).toBeVisible();

    if ((await p.locator("[data-workbench]").getAttribute("data-workbench-layout")) !== "split") {
      await p.locator("[data-toggle-drawer]").click();
      await p.locator('[data-rs-action="review"]').click();
    }
    await expect(p.locator("[data-workbench]")).toHaveAttribute("data-workbench-layout", "split");

    const headerBox = await header.boundingBox();
    expect(headerBox).not.toBeNull();
    expect(headerBox!.height).toBeLessThanOrEqual(46);

    await expect(launchers.locator("[data-open-pane]")).toHaveCount(0);
    await expect(launchers.locator("[data-wb-launcher-overflow]")).toHaveCount(0);

    const metrics = await launchers.evaluate((container) => {
      const cRect = container.getBoundingClientRect();
      const buttons = Array.from(container.querySelectorAll<HTMLElement>(".wb-overview-trigger")).map((btn) => {
        const r = btn.getBoundingClientRect();
        return {
          text: btn.textContent?.trim() ?? "",
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        };
      });
      return {
        scrollWidth: container.scrollWidth,
        clientWidth: container.clientWidth,
        containerLeft: cRect.left,
        containerRight: cRect.right,
        buttons,
      };
    });

    expect(metrics.buttons.length).toBe(1);
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
    for (const btn of metrics.buttons) {
      expect(btn.width).toBeGreaterThan(0);
      expect(btn.height).toBeGreaterThan(0);
      expect(btn.left).toBeGreaterThanOrEqual(metrics.containerLeft - 1);
      expect(btn.right).toBeLessThanOrEqual(metrics.containerRight + 1);
      expect(btn.top).toBeGreaterThanOrEqual(headerBox!.y - 1);
      expect(btn.bottom).toBeLessThanOrEqual(headerBox!.y + headerBox!.height + 1);
    }

    // Overview trigger remains visible and clickable in compact single-row mode.
    const overviewBtn = launchers.locator("[data-overview-trigger]");
    await expect(overviewBtn).toBeVisible();
  }
});

test("REQ-132 regression: combined bounded palette diagnostics keep results and footer visible at 760x520", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });

  await p.setViewportSize({ width: 760, height: 520 });

  const sessionA = {
    session_key: "local:alpha",
    session_id: "alpha",
    host_id: "local",
    title: "Alpha live session",
    project_name: "atlas",
    project_path: "/repo/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  };

  const warnings40 = Array.from({ length: 40 }, (_, i) => {
    const idx = String(i + 1).padStart(2, "0");
    return `Session future-${idx}: unknown log format_version ${90 + i} while indexing /repo/atlas/sessions/future-${idx}/log.jsonl`;
  });

  const hits6 = Array.from({ length: 6 }, (_, i) => ({
    session_id: "alpha",
    session_key: "local:alpha",
    title: `Alpha live session hit ${i + 1}`,
    project_cwd: "/repo/atlas",
    turn_index: i,
    prompt_id: `p-${i + 1}`,
    role: "user",
    snippet: `Inspect cobalt_combined_diag_target match #${i + 1}`,
    matched_text: "cobalt_combined_diag_target",
  }));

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
                message: "index database locked by concurrent writer",
              },
            },
          }),
        );
        return;
      }
      if (req.type === "fs_catalog") {
        ws.send(
          JSON.stringify({
            id,
            res: {
              ok: false,
              error: {
                code: "fs_catalog_failed",
                message: "workspace directory permission denied",
              },
            },
          }),
        );
        return;
      }
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionA],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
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
      } else if (req.type === "search_conversations") {
        data = {
          hits: hits6,
          warnings: warnings40,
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

  const input = palette.locator("[data-palette-input]");
  await input.fill("cobalt_combined_diag_target");

  const diagnostics = palette.locator("[data-palette-diagnostics]");
  await expect(diagnostics).toBeVisible();
  await expect(diagnostics.locator("[data-palette-history-error]")).toContainText("History unavailable:");
  await expect(diagnostics.locator("[data-palette-files-error]")).toContainText("Files unavailable:");

  const warningBanner = diagnostics.locator("[data-palette-search-warning]");
  await expect(warningBanner).toContainText("40 search indexing warnings");

  const toggleBtn = diagnostics.locator("[data-palette-warnings-toggle]");
  await toggleBtn.scrollIntoViewIfNeeded();
  await toggleBtn.click();
  await expect(toggleBtn).toHaveText("Hide");

  const warningsList = diagnostics.locator("[data-palette-warnings-list]");
  await expect(warningsList).toBeVisible();
  const firstWarningItem = warningsList.locator(".palette-warning-item").first();
  await expect(firstWarningItem).toBeVisible();

  // Wait for requestAnimationFrame reveal scroll so the expanded warning text is immediately visible.
  await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  const diagBox = await diagnostics.boundingBox();
  const firstItemBox = await firstWarningItem.boundingBox();
  expect(diagBox).not.toBeNull();
  expect(firstItemBox).not.toBeNull();
  expect(diagBox!.height).toBeLessThanOrEqual(90);
  expect(firstItemBox!.y).toBeGreaterThanOrEqual(diagBox!.y - 1);
  expect(firstItemBox!.y).toBeLessThan(diagBox!.y + diagBox!.height - 8);

  // Keyboard Tab from "Hide" focuses the scrollable warning list, Arrow/Page scrolls it,
  // and Tab moves on through the category tablist and back to input without trapping focus.
  await toggleBtn.focus();
  await p.keyboard.press("Tab");
  await expect(warningsList).toBeFocused();
  const scrollBefore = await warningsList.evaluate((el) => el.scrollTop);
  await p.keyboard.press("PageDown");
  await p.keyboard.press("ArrowDown");
  const scrollAfter = await warningsList.evaluate((el) => el.scrollTop);
  expect(scrollAfter).toBeGreaterThan(scrollBefore);
  await p.keyboard.press("Tab");
  await expect(
    palette.getByRole("tablist", { name: "Search categories" }).getByRole("tab", { name: "All" }),
  ).toBeFocused();
  await p.keyboard.press("Tab");
  await expect(input).toBeFocused();

  const resultsList = palette.locator("#palette-listbox");
  const textResults = palette.locator('[data-palette-section="text"] .palette-item');
  await expect(textResults).toHaveCount(6);

  const bodyBox = await resultsList.boundingBox();
  const firstResultBox = await textResults.nth(0).boundingBox();
  const secondResultBox = await textResults.nth(1).boundingBox();
  const footerBox = await palette.locator(".palette-foot").boundingBox();

  expect(bodyBox).not.toBeNull();
  expect(firstResultBox).not.toBeNull();
  expect(secondResultBox).not.toBeNull();
  expect(footerBox).not.toBeNull();

  // At least 2 selectable results must fit completely inside .palette-body.
  expect(firstResultBox!.y).toBeGreaterThanOrEqual(bodyBox!.y - 1);
  expect(secondResultBox!.y + secondResultBox!.height).toBeLessThanOrEqual(
    bodyBox!.y + bodyBox!.height + 1,
  );

  // Footer must remain completely visible within the 760x520 viewport.
  expect(footerBox!.height).toBeGreaterThan(0);
  expect(footerBox!.y + footerBox!.height).toBeLessThanOrEqual(520);
});

test("REQ-135 regression: 16-launcher session uses accessible overflow menu without clipping or crushing title at 920x620 and 901x620", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });

  const sessionA = {
    session_key: "local:dense",
    session_id: "dense-session-42",
    host_id: "local",
    title: "Dense production rollout session",
    project_name: "atlas",
    project_path: "/repo/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  };

  // 15 attachments (Files + Plan + 6 jobs + 4 artifacts + 1 surface + Diff + Terminal)
  // + Overview = 16 total workbench launchers.
  const jobs6 = Array.from({ length: 6 }, (_, i) => ({
    handle: `job-${i + 1}`,
    label: `Worker Job ${i + 1}`,
    job_kind: i % 2 === 0 ? "background" : "subagent",
    state: "running",
  }));
  const artifacts4 = Array.from({ length: 4 }, (_, i) => ({
    artifact_key: `art-${i + 1}`,
    path: `reports/report-${i + 1}.md`,
    title: `Report ${i + 1}`,
    kind: "markdown",
  }));

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      if (!req?.type) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionA],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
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
          attached: {
            active_plan: { title: "Rollout Plan", content: "# Plan" },
            jobs: jobs6,
            todos: [],
            surfaces: [{ plugin: "preview", surface_id: "Live Preview" }],
            flags: [],
            artifacts: artifacts4,
          },
          queued_inputs: [],
          fyi_updates: [],
        };
      } else if (req.type === "fs_list") {
        data = {
          rel_path: req.rel_path ?? "",
          entries: [
            {
              name: "README.md",
              rel_path: "README.md",
              kind: "file",
              size: 42,
            },
          ],
        };
      } else if (req.type === "fs_catalog") {
        data = { entries: [] };
      } else if (req.type === "list_historical_sessions") {
        data = { entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  for (const vp of [
    { width: 920, height: 620 },
    { width: 901, height: 620 },
  ]) {
    await p.setViewportSize(vp);
    await p.goto("/?pt_token=test");
    await expect(
      p.locator(".session", { hasText: "Dense production rollout session" }),
    ).toBeVisible();

    const header = p.locator(".workbench-bar");
    const launchers = p.locator(".wb-actions");
    const titleSpan = header.locator(".wb-bar-head .wb-bar-title > span.truncate");
    await expect(header).toBeVisible();
    await expect(launchers).toBeVisible();

    // Main conversation header renders only the Overview trigger; dismiss auto-expanded Overview (running subagents) before checking closed state.
    await expect(launchers.locator("[data-open-pane]")).toHaveCount(0);
    await expect(launchers.locator("[data-wb-launcher-overflow]")).toHaveCount(0);
    await expect(p.locator("[data-wb-launcher-menu]")).toHaveCount(0);
    if ((await p.locator("[data-overview-popover]").count()) > 0) {
      await p.locator("[data-overview-close]").click();
    }
    await expect(p.locator("[data-overview-popover]")).toHaveCount(0);

    // Open Files (from the empty right sidebar on first pass, or select the restored tab on second pass) to enter split mode above the 900px full-layout breakpoint.
    if ((await p.locator('[data-tab-id="files"]').count()) > 0) {
      await p.locator('[data-tab-id="files"] .rs-tab-btn').click();
    } else {
      await p.locator("[data-toggle-drawer]").click();
      const openFilesAction = p.locator('[data-rs-action="files"]');
      await expect(openFilesAction).toBeVisible();
      await openFilesAction.click();
    }
    await expect(p.locator("[data-workbench]")).toHaveAttribute(
      "data-workbench-layout",
      "split",
    );
    const filesPane = p.locator("[data-files-pane]");
    await expect(filesPane).toBeVisible();
    await expect(filesPane.locator("[data-fs-error]")).toHaveCount(0);
    await expect(filesPane).toContainText("README.md");

    const headerBox = await header.boundingBox();
    const titleBox = await titleSpan.boundingBox();
    expect(headerBox).not.toBeNull();
    expect(titleBox).not.toBeNull();
    expect(headerBox!.height).toBeLessThanOrEqual(46);
    expect(titleBox!.width).toBeGreaterThanOrEqual(60);

    const clipMetrics = await header.evaluate((barEl) => {
      const lEl = barEl.querySelector<HTMLElement>(".wb-actions")!;
      return {
        barScrollWidth: barEl.scrollWidth,
        barClientWidth: barEl.clientWidth,
        launchersScrollWidth: lEl.scrollWidth,
        launchersClientWidth: lEl.clientWidth,
      };
    });
    expect(clipMetrics.barScrollWidth).toBeLessThanOrEqual(
      clipMetrics.barClientWidth + 1,
    );
    expect(clipMetrics.launchersScrollWidth).toBeLessThanOrEqual(
      clipMetrics.launchersClientWidth + 1,
    );

    // Overview remains directly visible and unclipped, and reveals the session's files and jobs on demand.
    const overviewBtn = launchers.locator("[data-overview-trigger]");
    await expect(overviewBtn).toBeVisible();
    await expect(overviewBtn).toHaveAttribute("aria-expanded", "false");
    await overviewBtn.click();

    const overview = p.locator("[data-overview-popover]");
    await expect(overview).toBeVisible();
    await expect(overviewBtn).toHaveAttribute("aria-expanded", "true");
    const firstArtifact = overview.locator('[data-overview-item^="artifact:attached:"]').first();
    await expect(firstArtifact).toBeVisible();
    const artifactKey = (await firstArtifact.getAttribute("data-overview-item"))!.replace(
      "artifact:attached:",
      "",
    );
    await firstArtifact.click();

    await expect(overview).toBeVisible();
    await expect(overviewBtn).toHaveAttribute("aria-expanded", "true");
    await expect(p.locator(`[data-tab-id="file:${artifactKey}"]`)).toBeVisible();
    await overviewBtn.click();
    await expect(overview).toHaveCount(0);
    await expect(overviewBtn).toHaveAttribute("aria-expanded", "false");
  }
});

test("H6: CommandPalette shows Searching… while FTS5 search is in flight and highlights matched terms", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  let resolveSearch: (() => void) | undefined;
  let searchStartedResolve: (() => void) | undefined;
  const searchStarted = new Promise<void>((res) => {
    searchStartedResolve = res;
  });

  const sessionA = {
    session_key: "local:h6-search",
    session_id: "h6-search",
    host_id: "local",
    remote_host_label: null,
    title: "Alpha",
    project_path: "/tmp/alpha",
    project_name: "alpha",
    starred: false,
    lifecycle: "live",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      if (req.type === "search_conversations") {
        searchStartedResolve?.();
        resolveSearch = () => {
          ws.send(
            JSON.stringify({
              id,
              res: {
                ok: true,
                data: {
                  hits: [
                    {
                      session_key: "local:h6-search",
                      session_id: "h6-search",
                      title: "Alpha",
                      project_cwd: "/tmp/alpha",
                      turn_index: 0,
                      prompt_id: "p-1",
                      role: "assistant",
                      snippet:
                        "🚀 Keep «literal», unmatched «, nested ««x»», and zirconium stall.",
                      matched_text: "zirconium",
                      highlight_ranges: [[50, 59]],
                    },
                  ],
                  warnings: [],
                },
              },
            }),
          );
        };
        return;
      }
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionA],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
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
      } else if (req.type === "list_historical_sessions") {
        data = { entries: [] };
      } else if (req.type === "fs_catalog") {
        data = { entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Alpha" })).toBeVisible();

  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();

  const input = palette.getByRole("combobox", { name: "Search" });
  await input.fill("zirconium");

  // While debouncing and in flight, show "Searching…" instead of false empty state.
  await expect(palette.locator("[data-palette-searching]")).toHaveText("Searching…");
  await expect(palette.getByText(/No matching/)).toHaveCount(0);

  await searchStarted;
  await expect(palette.locator("[data-palette-searching]")).toHaveText("Searching…");

  resolveSearch?.();

  const textSection = palette.locator('[data-palette-section="text"]');
  await expect(textSection).toBeVisible();
  const mark = textSection.locator("mark.palette-match");
  await expect(mark).toHaveCount(1);
  await expect(mark).toHaveText("zirconium");
  await expect(textSection.locator(".palette-item-title")).toHaveText(
    "🚀 Keep «literal», unmatched «, nested ««x»», and zirconium stall.",
  );

  // Verify text-search subtitle ("Alpha · Turn 1") stacks cleanly on its own line
  // and never truncates at either 1340x870 or 760x520.
  const sub = textSection.locator(".palette-item-sub");
  await expect(sub).toHaveText("Alpha · Turn 1");
  for (const vp of [
    { width: 1340, height: 870 },
    { width: 760, height: 520 },
  ]) {
    await p.setViewportSize(vp);
    const geom = await textSection.locator(".palette-item").first().evaluate((row) => {
      const titleEl = row.querySelector<HTMLElement>(".palette-item-title");
      const subEl = row.querySelector<HTMLElement>(".palette-item-sub");
      const turnEl = row.querySelector<HTMLElement>(".palette-item-sub-turn");
      if (!titleEl || !subEl || !turnEl) return null;
      const tr = titleEl.getBoundingClientRect();
      const sr = subEl.getBoundingClientRect();
      return {
        subStackedBelowTitle: sr.top >= tr.bottom - 1,
        subScrollWidth: subEl.scrollWidth,
        subClientWidth: subEl.clientWidth,
        turnScrollWidth: turnEl.scrollWidth,
        turnClientWidth: turnEl.clientWidth,
      };
    });
    expect(geom).not.toBeNull();
    expect(geom!.subStackedBelowTitle).toBe(true);
    expect(geom!.subScrollWidth).toBeLessThanOrEqual(geom!.subClientWidth + 1);
    expect(geom!.turnScrollWidth).toBeLessThanOrEqual(geom!.turnClientWidth + 1);
  }
});

test("H6: repeated Enter on focused palette option button or input prevents native activation", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?demo");
  await expect(p.locator(".sidebar")).toBeVisible();

  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();

  const input = palette.getByRole("combobox", { name: "Search" });
  await input.fill("Toggle sidebar");
  const toggleBtn = palette.locator('[data-command-id="toggleSidebar"]');
  await expect(toggleBtn).toBeVisible();

  // Repeated Enter on the palette input is prevented and does not activate or close palette.
  const inputPrevented = await input.evaluate((el) => {
    const ev = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(inputPrevented).toBe(true);
  await expect(palette).toBeVisible();
  await expect(p.locator(".sidebar")).toBeVisible();

  // Focus the option <button> directly and dispatch repeated Enter:
  // defaultPrevented MUST be true so WebKit's native button click cannot fire.
  await toggleBtn.focus();
  await expect(toggleBtn).toBeFocused();
  const optionPrevented = await toggleBtn.evaluate((el) => {
    const ev = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(optionPrevented).toBe(true);
  await expect(palette).toBeVisible();
  await expect(p.locator(".sidebar")).toBeVisible();
});

test("H6: Escape cancels shortcut recording without closing Shortcuts modal and IME keyCode 229 is ignored", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  const sessionA = {
    session_key: "local:h6-ime",
    session_id: "h6-ime",
    host_id: "local",
    remote_host_label: null,
    title: "IME Guard Session",
    project_path: "/tmp/ime",
    project_name: "ime",
    starred: false,
    lifecycle: "live",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionA],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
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
  const sessionBtn = p.locator('.session.row[data-session-id="local:h6-ime"] > button.fill');
  await expect(sessionBtn).toBeVisible();

  // 1. Escape during shortcut recording cancels recording & restores focus without closing modal.
  await p.keyboard.press("Meta+Slash");
  const modal = p.locator(".modal");
  await expect(modal).toBeVisible();
  const row = modal.locator('.result[data-command-id="newSession"]');
  await row.click();
  await expect(row).toContainText("Press shortcut…");

  await p.keyboard.press("Escape");
  await expect(modal).toBeVisible();
  await expect(row).not.toContainText("Press shortcut…");
  await expect(row).toBeFocused();

  // Second Escape closes the Shortcuts modal.
  await p.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);

  // 2. WebKit IME keyCode 229 on inline rename does not commit or cancel rename.
  await sessionBtn.dblclick();
  const renameInput = p.locator("[data-rename-session]");
  await expect(renameInput).toBeVisible();
  await renameInput.evaluate((el) => {
    for (const key of ["Enter", "Escape"]) {
      const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      Object.defineProperty(ev, "keyCode", { value: 229 });
      el.dispatchEvent(ev);
    }
  });
  await expect(renameInput).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(renameInput).toHaveCount(0);

  // Escape belongs to Overview only while the trigger or popover has focus.
  // WebKit does not focus a button when clicked.
  await p.locator("[data-overview-trigger]").press("Enter");
  const overview = p.locator("[data-overview-popover]");
  await expect(overview).toBeVisible();
  await p.evaluate(() => {
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    Object.defineProperty(ev, "keyCode", { value: 229 });
    window.dispatchEvent(ev);
  });
  await expect(overview).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(overview).toHaveCount(0);
});

test("H6: keyboard session navigation scrolls active sidebar row into view", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.setViewportSize({ width: 1200, height: 480 });

  const sessions = Array.from({ length: 24 }, (_, idx) => ({
    session_key: `local:h6-s${idx + 1}`,
    session_id: `h6-s${idx + 1}`,
    host_id: "local",
    remote_host_label: null,
    title: `Session ${String(idx + 1).padStart(2, "0")}`,
    project_path: "/tmp/many",
    project_name: "many",
    starred: false,
    lifecycle: "live",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
  }));

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions,
          archived_recent: [],
          slash_commands: [],
          hosts: [],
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
  await expect(p.locator('.session.row[data-session-id="local:h6-s1"]')).toHaveClass(/chosen/);

  // Confirm session 24 is initially scrolled below the visible sidebar scroll area.
  const initiallyOffscreen = await p.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>("aside.sidebar .scroll");
    const last = document.querySelector<HTMLElement>('.session.row[data-session-id="local:h6-s24"]');
    if (!scroller || !last) return false;
    const sr = scroller.getBoundingClientRect();
    const lr = last.getBoundingClientRect();
    return lr.bottom > sr.bottom + 2;
  });
  expect(initiallyOffscreen).toBe(true);

  // Navigate to previous session (wraps from Session 01 -> Session 24) via keyboard.
  await p.keyboard.press("Meta+Alt+BracketLeft");
  await expect(p.locator('.session.row[data-session-id="local:h6-s24"]')).toHaveClass(/chosen/);

  // Wait for rAF scrollIntoView({ block: "nearest" }) to bring Session 24 into view.
  await expect
    .poll(async () =>
      p.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>("aside.sidebar .scroll");
        const last = document.querySelector<HTMLElement>(
          '.session.row[data-session-id="local:h6-s24"]',
        );
        if (!scroller || !last) return false;
        const sr = scroller.getBoundingClientRect();
        const lr = last.getBoundingClientRect();
        return lr.top >= sr.top - 2 && lr.bottom <= sr.bottom + 2;
      }),
    )
    .toBe(true);
});

test("H6: palette shows [data-palette-searching] alongside matching local session results while RPC is pending", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.setViewportSize({ width: 1340, height: 870 });

  let resolveSearch: (() => void) | undefined;
  let searchStartedResolve: (() => void) | undefined;
  const searchStarted = new Promise<void>((res) => {
    searchStartedResolve = res;
  });

  const sessionAlpha = {
    session_key: "local:h6-alpha",
    session_id: "h6-alpha",
    host_id: "local",
    remote_host_label: null,
    title: "Alpha",
    project_path: "/tmp/alpha",
    project_name: "alpha",
    starred: false,
    lifecycle: "live",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      if (req.type === "search_conversations") {
        searchStartedResolve?.();
        resolveSearch = () => {
          ws.send(
            JSON.stringify({
              id,
              res: {
                ok: true,
                data: {
                  hits: [
                    {
                      session_key: "local:h6-alpha",
                      session_id: "h6-alpha",
                      title: "Alpha",
                      project_cwd: "/tmp/alpha",
                      turn_index: 0,
                      prompt_id: "p-1",
                      role: "assistant",
                      snippet: "Discussed Alpha architecture notes.",
                      matched_text: "Alpha",
                      highlight_ranges: [[10, 15]],
                    },
                  ],
                  warnings: [],
                },
              },
            }),
          );
        };
        return;
      }
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionAlpha],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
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
      } else if (req.type === "list_historical_sessions" || req.type === "fs_catalog") {
        data = { entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Alpha" })).toBeVisible();

  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();

  const input = palette.getByRole("combobox", { name: "Search" });
  await input.fill("Alpha");

  // Local session match is visible immediately, AND searching indicator renders alongside it.
  const localMatch = palette.locator('[data-palette-section="sessions"] [data-session-id="local:h6-alpha"]');
  await expect(localMatch).toBeVisible();
  await expect(palette.locator("[data-palette-searching]")).toBeVisible();

  await searchStarted;
  await expect(localMatch).toBeVisible();
  await expect(palette.locator("[data-palette-searching]")).toBeVisible();

  // Once the search_conversations RPC resolves, [data-palette-searching] disappears
  // and the text search hit appears alongside the local session match.
  resolveSearch?.();
  await expect(palette.locator("[data-palette-searching]")).toHaveCount(0);
  await expect(localMatch).toBeVisible();
  await expect(palette.locator('[data-palette-section="text"]')).toBeVisible();
});

test("H6: [data-palette-searching] stays visible outside overflowing 20-match local list at normal and narrow viewports", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });

  const sessions = Array.from({ length: 20 }, (_, i) => {
    const num = String(i + 1).padStart(2, "0");
    return {
      session_key: `local:h6-overflow-${num}`,
      session_id: `h6-overflow-${num}`,
      host_id: "local",
      remote_host_label: null,
      title: `OverflowMatch Session ${num}`,
      project_path: `/tmp/overflow-${num}`,
      project_name: `overflow-${num}`,
      starred: false,
      lifecycle: "live",
      activity: {},
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
      warm_cache: { state: "unknown_or_cold" },
    };
  });

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      if (req.type === "search_conversations") {
        // Intentionally leave pending so [data-palette-searching] remains visible.
        return;
      }
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions,
          archived_recent: [],
          slash_commands: [],
          hosts: [],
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
      } else if (req.type === "list_historical_sessions" || req.type === "fs_catalog") {
        data = { entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  for (const viewport of [
    { width: 1340, height: 870 },
    { width: 760, height: 520 },
  ]) {
    await p.setViewportSize(viewport);
    await p.goto("/?pt_token=test");
    await expect(p.locator(".session", { hasText: "OverflowMatch Session 01" })).toBeVisible();

    await p.keyboard.press("Meta+KeyK");
    const palette = p.locator("[data-command-palette]");
    await expect(palette).toBeVisible();

    const input = palette.getByRole("combobox", { name: "Search" });
    await input.fill("OverflowMatch");

    // Verify all 20 local matches render and the scrolling list overflows.
    await expect(palette.locator('[data-palette-section="sessions"] .palette-item')).toHaveCount(20);
    const listOverflows = await palette
      .locator("#palette-listbox")
      .evaluate((el) => el.scrollHeight > el.clientHeight);
    expect(listOverflows).toBe(true);

    // Exactly one [data-palette-searching] strip renders outside the scrolling list,
    // fully inside .modal.palette and within the viewport.
    const searching = palette.locator("[data-palette-searching]");
    await expect(searching).toHaveCount(1);
    await expect(searching).toBeVisible();

    const modalBox = await p.locator(".modal.palette").boundingBox();
    const searchingBox = await searching.boundingBox();
    expect(modalBox).not.toBeNull();
    expect(searchingBox).not.toBeNull();
    expect(searchingBox!.y).toBeGreaterThanOrEqual(modalBox!.y);
    expect(searchingBox!.y + searchingBox!.height).toBeLessThanOrEqual(
      modalBox!.y + modalBox!.height + 1,
    );
    expect(searchingBox!.y).toBeGreaterThanOrEqual(0);
    expect(searchingBox!.y + searchingBox!.height).toBeLessThanOrEqual(viewport.height);

    await p.keyboard.press("Escape");
    await expect(palette).toHaveCount(0);
  }
});

test("Command Palette polish: leading icons, match highlights across all sections, empty-query action cap, head spinner, and stale text dimming during debounce", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });

  const pendingSearches: Array<{
    query: string;
    resolve: (hits: Array<Record<string, unknown>>) => void;
  }> = [];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      if (req.type === "search_conversations") {
        pendingSearches.push({
          query: String(req.query ?? ""),
          resolve: (hits) => {
            ws.send(
              JSON.stringify({
                id,
                res: { ok: true, data: { hits, warnings: [] } },
              }),
            );
          },
        });
        return;
      }
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:pol-1",
              session_id: "pol-1",
              host_id: "local",
              remote_host_label: null,
              title: "Terminal layout work",
              project_path: "/tmp/polytome",
              project_name: "polytome",
              starred: false,
              lifecycle: "live",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          header: {
            active_model: "Model",
            permission_monitor: "standard",
            active_facet: "execute",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      } else if (req.type === "list_historical_sessions") {
        data = {
          entries: [
            {
              host_id: "local",
              session_id: "hist-1",
              title: "Old terminal session",
              project_name: "polytome",
              is_live: false,
            },
          ],
        };
      } else if (req.type === "fs_catalog") {
        data = {
          entries: [
            { rel_path: "src/terminal.ts", workspace: null },
            { rel_path: "package.json", workspace: null },
            { rel_path: "docs/notes.md", workspace: null },
            { rel_path: "assets/logo.png", workspace: null },
          ],
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Terminal layout work" })).toBeVisible();

  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();
  await expect(p.getByRole("dialog", { name: "Command palette" })).toBeVisible();

  // Empty-query Actions are capped at 8.
  const actionsItems = palette.locator('[data-palette-section="actions"] .palette-item');
  await expect(actionsItems).toHaveCount(8);

  // Leading icons render for session, history, file-types, and actions.
  await expect(
    palette.locator('[data-palette-section="sessions"] [data-palette-icon="session"]').first(),
  ).toBeVisible();
  await expect(
    palette.locator('[data-palette-section="sessions"] [data-palette-icon="history"]').first(),
  ).toBeVisible();
  await expect(
    palette.locator('[data-palette-section="files"] [data-palette-icon="file-code"]'),
  ).toBeVisible();
  await expect(
    palette.locator('[data-palette-section="files"] [data-palette-icon="file-json"]'),
  ).toBeVisible();
  await expect(
    palette.locator('[data-palette-section="files"] [data-palette-icon="file-text"]'),
  ).toBeVisible();
  await expect(
    palette.locator('[data-palette-section="files"] [data-palette-icon="file-image"]'),
  ).toBeVisible();
  await expect(
    palette.locator('[data-palette-section="actions"] [data-palette-icon="action"]').first(),
  ).toBeVisible();

  // Typing "term" highlights matches with <mark class="palette-match"> across sessions, files, and actions.
  const input = palette.getByRole("combobox", { name: "Search" });
  await input.fill("term");

  await expect(
    palette.locator('[data-palette-section="sessions"] mark.palette-match').first(),
  ).toHaveText(/term/i);
  await expect(
    palette.locator('[data-palette-section="files"] mark.palette-match').first(),
  ).toHaveText(/term/i);
  await expect(
    palette.locator('[data-palette-section="actions"] mark.palette-match').first(),
  ).toHaveText(/term/i);

  // Inline spinner renders inside .palette-head (no bottom searching bar).
  await expect(palette.locator(".palette-head [data-palette-searching]")).toBeVisible();
  await expect(palette.locator(".palette-searching-inline")).toHaveCount(0);

  // Resolve first text search with a hit.
  await expect.poll(() => pendingSearches.length).toBe(1);
  pendingSearches[0]!.resolve([
    {
      session_key: "local:pol-1",
      title: "Terminal layout work",
      turn_index: 0,
      role: "assistant",
      snippet: "Updated terminal pane sizing",
      highlight_ranges: [[8, 16]],
    },
  ]);

  const textSection = palette.locator('[data-palette-section="text"]');
  await expect(textSection).toBeVisible();
  await expect(textSection.locator('[data-palette-icon="text"]')).toBeVisible();
  await expect(textSection.locator("mark.palette-match")).toHaveText("terminal");
  await expect(textSection).not.toHaveAttribute("data-palette-stale", "true");

  // Typing a query that matches no sessions/files/actions keeps the previous text hit visible
  // and dimmed, but excludes it from keyboard navigation and Enter selection while searching.
  await input.fill("terminzzzz");
  await expect(textSection).toBeVisible();
  await expect(textSection).toHaveAttribute("data-palette-stale", "true");
  await expect(palette.locator(".palette-head [data-palette-searching]")).toBeVisible();
  const staleTextItem = textSection.locator(".palette-item").first();
  await expect(staleTextItem).toHaveAttribute("aria-disabled", "true");
  await expect(staleTextItem).not.toHaveAttribute("data-kbd-focus", "true");
  await p.keyboard.press("ArrowDown");
  await expect(staleTextItem).not.toHaveAttribute("data-kbd-focus", "true");
  await p.keyboard.press("Enter");
  await expect(palette).toBeVisible();

  // Typing "termin" keeps the previous text hit visible and dimmed while debouncing/searching.
  await input.fill("termin");
  await expect(textSection).toBeVisible();
  await expect(textSection).toHaveAttribute("data-palette-stale", "true");
  await expect(palette.locator(".palette-head [data-palette-searching]")).toBeVisible();

  // Resolving the latest search clears the stale dimming and replaces the hit.
  await expect.poll(() => pendingSearches.length).toBeGreaterThanOrEqual(2);
  pendingSearches[pendingSearches.length - 1]!.resolve([
    {
      session_key: "local:pol-1",
      title: "Terminal layout work",
      turn_index: 1,
      role: "user",
      snippet: "Check terminfo settings",
      highlight_ranges: [[6, 12]],
    },
  ]);
  await expect(textSection).not.toHaveAttribute("data-palette-stale", "true");
  await expect(textSection.locator("mark.palette-match")).toHaveText("termin");
  await expect(textSection.locator(".palette-item").first()).not.toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await expect(palette.locator("[data-palette-searching]")).toHaveCount(0);
});

test("Copy conversation as Markdown, Copy last code block, and Collapse/Expand all projects via Cmd+K and context menus", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.setViewportSize({ width: 1340, height: 870 });
  await p.addInitScript(() => {
    const writes: string[] = [];
    (window as unknown as { __copiedTexts?: string[] }).__copiedTexts = writes;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          writes.push(text);
        },
      },
    });
  });
  await p.goto("/?demo");
  await expect(p.locator(".operator")).toContainText("startup");

  // 1. Switch to session "d" (Preview server, which has a fenced bash code block) and run Copy last code block via Cmd+K.
  await p.locator('[data-session-id="d"]').click();
  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();
  const input = palette.getByRole("combobox", { name: "Search" });
  await input.fill("Copy last code block");
  await p.keyboard.press("Enter");
  await expect(p.getByRole("status")).toContainText("Copied last code block");

  const afterCode = await p.evaluate(
    () => (window as unknown as { __copiedTexts?: string[] }).__copiedTexts?.at(-1) ?? "",
  );
  expect(afterCode).toBe("pnpm --dir ui dev --port 5173");

  // 2. Run Copy conversation as Markdown via Cmd+K.
  await p.keyboard.press("Meta+KeyK");
  await input.fill("Copy conversation as Markdown");
  await p.keyboard.press("Enter");
  await expect(p.getByRole("status")).toContainText("Copied conversation as Markdown");

  const afterMd = await p.evaluate(
    () => (window as unknown as { __copiedTexts?: string[] }).__copiedTexts?.at(-1) ?? "",
  );
  expect(afterMd).toContain("# Preview server");
  expect(afterMd).toContain("## User");
  expect(afterMd).toContain("## Assistant");

  // 3. Copy as Markdown from session context menu on session "a".
  await p.locator('[data-session-id="a"]').click({ button: "right" });
  await p.locator("[data-ctx-copy-markdown]").click();
  const afterCtxMd = await p.evaluate(
    () => (window as unknown as { __copiedTexts?: string[] }).__copiedTexts?.at(-1) ?? "",
  );
  expect(afterCtxMd).toContain("# Cold start regression");

  // 4. Collapse all projects via Cmd+K keeps active session's project ("atlas") open and collapses "rex".
  await p.keyboard.press("Meta+KeyK");
  await input.fill("Collapse all projects");
  await p.keyboard.press("Enter");
  await expect(
    p.locator('[data-project-group="local:atlas"] button.project'),
  ).toHaveAttribute("aria-expanded", "true");
  await expect(
    p.locator('[data-project-group="ssh:mini:rex"] button.project'),
  ).toHaveAttribute("aria-expanded", "false");

  // 5. Expand all projects via project context menu restores "rex".
  await p
    .locator('[data-project-group="local:atlas"] [aria-haspopup="menu"]')
    .click();
  await expect(p.locator("[data-collapse-all-projects]")).toBeVisible();
  await p.locator("[data-expand-all-projects]").click();
  await expect(
    p.locator('[data-project-group="ssh:mini:rex"] button.project'),
  ).toHaveAttribute("aria-expanded", "true");
});

test("palette ranks command prefixes over session substrings and omits fuzzy files", async ({ page }) => {
  await setupN2Mock(page, {
    catalog: { ok: true, entries: [{ rel_path: "s_e_s_s_i_o_n.md" }] },
  });
  await page.keyboard.press("Meta+KeyK");
  const palette = page.locator("[data-command-palette]");
  const files = palette.locator('[data-palette-section="files"]');
  await expect(files).toBeVisible();
  await palette.getByRole("combobox").fill("session");
  await expect(palette.locator('[data-palette-section="sessions"]')).toBeVisible();
  await expect(palette.locator("[data-palette-section]").first()).toHaveAttribute(
    "data-palette-section", "actions",
  );
  await expect(files).toHaveCount(0);
});

test("Cmd+K bottom category tabs filter sections, show tab empty states, keep input focus, and reset to All on reopen", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.setViewportSize({ width: 1340, height: 870 });

  const sessionA = {
    session_key: "local:alpha",
    session_id: "alpha",
    host_id: "local",
    title: "Alpha live session",
    project_name: "atlas",
    project_path: "/repo/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      if (!req?.type) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionA],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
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
      } else if (req.type === "list_historical_sessions") {
        data = { entries: [] };
      } else if (req.type === "fs_catalog") {
        data = {
          entries: [
            { rel_path: "src/app.tsx" },
            { rel_path: "src/router.ts" },
          ],
        };
      } else if (req.type === "search_conversations") {
        const q = String(req.query ?? "").toLowerCase();
        if (q.includes("zircon")) {
          data = {
            hits: [
              {
                session_key: "local:alpha",
                session_id: "alpha",
                title: "Alpha live session",
                project_cwd: "/repo/atlas",
                turn_index: 2,
                prompt_id: "p-2",
                role: "assistant",
                snippet: "Investigating zircon scheduler stall",
                matched_text: "zircon",
                highlight_ranges: [[14, 20]],
              },
            ],
            warnings: Array.from({ length: 70 }, (_, i) => `synthetic warning ${i + 1}`),
          };
        } else {
          data = { hits: [], warnings: [] };
        }
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Alpha live session" })).toBeVisible();

  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();

  const input = palette.getByRole("combobox", { name: "Search" });
  const tablist = palette.getByRole("tablist", { name: "Search categories" });
  await expect(tablist).toBeVisible();

  const allTab = tablist.getByRole("tab", { name: "All" });
  const sessionsTab = tablist.getByRole("tab", { name: "Sessions" });
  const textTab = tablist.getByRole("tab", { name: "Text" });
  const filesTab = tablist.getByRole("tab", { name: "Files" });
  const actionsTab = tablist.getByRole("tab", { name: "Actions" });

  await expect(allTab).toHaveAttribute("aria-selected", "true");
  await expect(sessionsTab).toHaveAttribute("aria-selected", "false");
  await expect(textTab).toHaveAttribute("aria-selected", "false");
  await expect(filesTab).toHaveAttribute("aria-selected", "false");
  await expect(actionsTab).toHaveAttribute("aria-selected", "false");

  // Default All tab shows Sessions, Files, and Actions sections.
  await expect(palette.locator('[data-palette-section="sessions"]')).toBeVisible();
  await expect(palette.locator('[data-palette-section="files"]')).toBeVisible();
  await expect(palette.locator('[data-palette-section="actions"]')).toBeVisible();

  // Switch to Files tab -> filters to only Files, keeps focus in search input.
  await filesTab.click();
  await expect(filesTab).toHaveAttribute("aria-selected", "true");
  await expect(allTab).toHaveAttribute("aria-selected", "false");
  await expect(input).toBeFocused();
  await expect(palette.locator('[data-palette-section="files"]')).toBeVisible();
  await expect(palette.locator('[data-palette-section="sessions"]')).toHaveCount(0);
  await expect(palette.locator('[data-palette-section="actions"]')).toHaveCount(0);
  await expect(
    palette.locator('[data-palette-section="files"] .palette-item').first(),
  ).toHaveAttribute("aria-selected", "true");

  // Switch to Sessions tab -> filters to only Sessions, keeps focus in search input.
  await sessionsTab.click();
  await expect(sessionsTab).toHaveAttribute("aria-selected", "true");
  await expect(input).toBeFocused();
  await expect(palette.locator('[data-palette-section="sessions"]')).toBeVisible();
  await expect(palette.locator('[data-palette-section="files"]')).toHaveCount(0);
  await expect(palette.locator('[data-palette-section="actions"]')).toHaveCount(0);

  // Switch to Actions tab -> filters to only Actions, keyboard nav works immediately.
  await actionsTab.click();
  await expect(actionsTab).toHaveAttribute("aria-selected", "true");
  await expect(input).toBeFocused();
  await expect(palette.locator('[data-palette-section="actions"]')).toBeVisible();
  await expect(palette.locator('[data-palette-section="sessions"]')).toHaveCount(0);
  const firstActionId = await palette
    .locator('[data-palette-section="actions"] .palette-item')
    .nth(0)
    .getAttribute("data-palette-item");
  const secondActionId = await palette
    .locator('[data-palette-section="actions"] .palette-item')
    .nth(1)
    .getAttribute("data-palette-item");
  expect(firstActionId).toBeTruthy();
  expect(secondActionId).toBeTruthy();
  await expect(
    palette.locator(`[data-palette-item="${firstActionId}"]`),
  ).toHaveAttribute("data-kbd-focus", "true");
  await p.keyboard.press("ArrowDown");
  await expect(
    palette.locator(`[data-palette-item="${secondActionId}"]`),
  ).toHaveAttribute("data-kbd-focus", "true");

  // Switch to Text tab with empty query -> shows minimum-length empty state.
  await textTab.click();
  await expect(textTab).toHaveAttribute("aria-selected", "true");
  await expect(input).toBeFocused();
  await expect(palette.locator(".palette-empty")).toContainText(
    "Type at least 2 characters to search conversation text",
  );

  // Typing continues seamlessly because focus stayed in the search input.
  await p.keyboard.type("zircon");
  await expect(input).toHaveValue("zircon");
  await expect(palette.locator('[data-palette-section="text"]')).toBeVisible();
  await expect(
    palette.locator('[data-palette-section="text"] .palette-item').first(),
  ).toHaveAttribute("aria-selected", "true");

  // Defensively capped warnings: 70 warnings -> summary shows 70, expanded list mounts 50 + overflow row.
  const warningBanner = palette.locator("[data-palette-search-warning]");
  await expect(warningBanner).toContainText("70 search indexing warnings");
  await palette.locator("[data-palette-warnings-toggle]").click();
  const warningItems = palette.locator("[data-palette-warnings-list] .palette-warning-item");
  await expect(warningItems).toHaveCount(51);
  await expect(warningItems.last()).toHaveText("…and 20 more");

  // Unmatched query on Files tab shows Files-specific empty state.
  await filesTab.click();
  await expect(palette.locator(".palette-empty")).toHaveText("No matching files");

  // Closing and reopening resets active tab to All.
  await p.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await p.keyboard.press("Meta+KeyK");
  await expect(palette).toBeVisible();
  await expect(
    palette.getByRole("tablist", { name: "Search categories" }).getByRole("tab", { name: "All" }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(palette.locator('[data-palette-section="sessions"]')).toBeVisible();
  await expect(palette.locator('[data-palette-section="files"]')).toBeVisible();
  await expect(palette.locator('[data-palette-section="actions"]')).toBeVisible();
});

test("Cmd+K category tabs support keyboard-only switching to an empty category and back to All without losing query", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?demo");
  await expect(p.locator(".operator")).toContainText("startup");

  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();

  const input = palette.getByRole("combobox", { name: "Search" });
  const tablist = palette.getByRole("tablist", { name: "Search categories" });
  const allTab = tablist.getByRole("tab", { name: "All" });
  const sessionsTab = tablist.getByRole("tab", { name: "Sessions" });
  const textTab = tablist.getByRole("tab", { name: "Text" });
  const actionsTab = tablist.getByRole("tab", { name: "Actions" });

  // Roving tabIndex: only the active tab is tabbable.
  await expect(allTab).toHaveAttribute("tabindex", "0");
  await expect(sessionsTab).toHaveAttribute("tabindex", "-1");
  await expect(textTab).toHaveAttribute("tabindex", "-1");
  await expect(actionsTab).toHaveAttribute("tabindex", "-1");

  // Type a query that matches Actions ("Toggle terminal") but has no Sessions matches.
  await input.fill("Toggle terminal");
  await expect(
    palette.locator('[data-palette-section="actions"] [data-command-id="toggleTerminal"]'),
  ).toBeVisible();

  // Only Actions section is visible, so Tab moves directly to the active tab ("All").
  await p.keyboard.press("Tab");
  await expect(allTab).toBeFocused();
  await expect(input).toHaveValue("Toggle terminal");

  // ArrowRight moves roving focus and selects Sessions (an empty category for this query).
  await p.keyboard.press("ArrowRight");
  await expect(sessionsTab).toBeFocused();
  await expect(sessionsTab).toHaveAttribute("aria-selected", "true");
  await expect(sessionsTab).toHaveAttribute("tabindex", "0");
  await expect(allTab).toHaveAttribute("tabindex", "-1");
  await expect(palette.locator(".palette-empty")).toHaveText("No matching sessions");
  await expect(input).toHaveValue("Toggle terminal");

  // Tab returns focus to the search input while preserving the query and empty category.
  await p.keyboard.press("Tab");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Toggle terminal");

  // Shift+Tab reaches the active empty category tab ("Sessions") again.
  await p.keyboard.press("Shift+Tab");
  await expect(sessionsTab).toBeFocused();

  // End jumps to Actions, Home jumps back to All, keeping the query intact.
  await p.keyboard.press("End");
  await expect(actionsTab).toBeFocused();
  await expect(actionsTab).toHaveAttribute("aria-selected", "true");
  await expect(
    palette.locator('[data-palette-section="actions"] [data-command-id="toggleTerminal"]'),
  ).toBeVisible();

  await p.keyboard.press("Home");
  await expect(allTab).toBeFocused();
  await expect(allTab).toHaveAttribute("aria-selected", "true");
  await expect(allTab).toHaveAttribute("tabindex", "0");
  await expect(actionsTab).toHaveAttribute("tabindex", "-1");
  await expect(input).toHaveValue("Toggle terminal");

  // ArrowDown from the focused tab returns focus to the input without losing the query.
  await p.keyboard.press("ArrowDown");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Toggle terminal");
  await expect(
    palette.locator('[data-palette-section="actions"] [data-command-id="toggleTerminal"]'),
  ).toBeVisible();
});

test("Cmd+K Actions tab falls back to fuzzy matching even when a hidden file has a direct hit", async ({
  page: p,
}) => {
  await setupN2Mock(p, {
    catalog: {
      ok: true,
      entries: [{ rel_path: "trm.txt" }],
    },
  });

  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();

  const input = palette.getByRole("combobox", { name: "Search" });
  const tablist = palette.getByRole("tablist", { name: "Search categories" });
  const actionsTab = tablist.getByRole("tab", { name: "Actions" });

  await expect(palette.locator('[data-palette-section="files"]')).toBeVisible();

  // In "All", the direct file hit ("trm.txt") suppresses global subsequence fallback.
  await input.fill("trm");
  await expect(
    palette.locator('[data-palette-section="files"] [data-file-path="trm.txt"]'),
  ).toBeVisible();
  await expect(palette.locator('[data-palette-section="actions"]')).toHaveCount(0);

  // Switching to "Actions" evaluates fallback within Actions alone, finding "Toggle terminal".
  await actionsTab.click();
  await expect(actionsTab).toHaveAttribute("aria-selected", "true");
  await expect(
    palette.locator('[data-palette-section="actions"] [data-command-id="toggleTerminal"]'),
  ).toBeVisible();
  await expect(palette.locator(".palette-empty")).toHaveCount(0);
});

test("Cmd+K Backspace on focused category tab deletes full Unicode grapheme without leaving lone surrogate", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });
  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?demo");
  await expect(p.locator(".operator")).toContainText("startup");

  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();

  const input = palette.getByRole("combobox", { name: "Search" });
  const tablist = palette.getByRole("tablist", { name: "Search categories" });
  const allTab = tablist.getByRole("tab", { name: "All" });

  await input.fill("fix😀");
  await expect(input).toHaveValue("fix😀");

  await p.keyboard.press("Shift+Tab");
  await expect(allTab).toBeFocused();

  await p.keyboard.press("Backspace");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("fix");
  expect(await input.inputValue()).not.toBe("fix\ud83d");
});

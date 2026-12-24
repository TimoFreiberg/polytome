import { test, expect, type Page } from "@playwright/test";

function isMacUserAgent(ua: string): boolean {
  return /Mac|iPhone|iPad|iPod/i.test(ua);
}

async function setupMockBridge(
  p: Page,
  sessions: Array<Record<string, unknown>>,
) {
  const rpcCalls: Array<{ type: string; [key: string]: unknown }> = [];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const parsed = JSON.parse(String(m));
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;
      rpcCalls.push(req);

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
          header: {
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
        };
      } else if (req.type === "fs_list") {
        data = { entries: [] };
      } else if (req.type === "fs_read") {
        data = {
          path: req.rel_path ?? "README.md",
          content: "# Atlas\n",
          mtime_ms: 1,
          truncated: false,
          binary: false,
        };
      } else if (req.type === "diff_summary") {
        data = {
          vcs: "git",
          files: [],
          truncated: false,
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  return rpcCalls;
}

test.describe("FR #25: Cmd+W closes active tab or transcript", () => {
  test("closeTab appears in command palette and shortcuts modal with platform default", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await setupMockBridge(p, [
      {
        session_key: "local:alpha",
        session_id: "alpha",
        host_id: "local",
        title: "Alpha live session",
        project_name: "atlas",
        project_path: "/tmp/atlas",
        activity: {},
        archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "live",
      },
    ]);

    await p.goto("/?pt_token=test");
    await expect(
      p.locator(".session", { hasText: "Alpha live session" }),
    ).toBeVisible();

    const ua = await p.evaluate(() => navigator.platform || navigator.userAgent);
    const expectedGlyph = isMacUserAgent(ua) ? "⌘W" : "⌃W";

    // Command palette lists closeTab with expected shortcut badge.
    await p.keyboard.press("Meta+KeyK");
    const palette = p.locator("[data-command-palette]");
    await expect(palette).toBeVisible();
    await palette.getByRole("combobox", { name: "Search" }).fill("Close tab");
    const closeRow = palette.locator('[data-command-id="closeTab"]');
    await expect(closeRow).toBeVisible();
    await expect(closeRow.locator("kbd")).toHaveText(expectedGlyph);
    await p.keyboard.press("Escape");

    // Shortcuts modal lists closeTab with expected shortcut badge.
    await p.keyboard.press("Meta+Slash");
    const shortcutsDialog = p.getByRole("dialog", { name: "Settings" });
    await expect(shortcutsDialog).toBeVisible();
    const shortcutRow = shortcutsDialog.locator('[data-command-id="closeTab"]');
    await expect(shortcutRow).toBeVisible();
    await expect(shortcutRow.locator("kbd")).toHaveText(expectedGlyph);
    await p.keyboard.press("Escape");
  });

  test("Cmd+W closes active right-sidebar tab first while keeping session open, even from composer", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    const rpcCalls = await setupMockBridge(p, [
      {
        session_key: "local:alpha",
        session_id: "alpha",
        host_id: "local",
        title: "Alpha live session",
        project_name: "atlas",
        project_path: "/tmp/atlas",
        activity: {},
        archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "live",
      },
    ]);

    await p.goto("/?pt_token=test");
    const alphaRow = p.locator(".session", { hasText: "Alpha live session" });
    await expect(alphaRow).toBeVisible();
    await expect(alphaRow).toHaveClass(/chosen/);

    const ua = await p.evaluate(() => navigator.platform || navigator.userAgent);
    const closeChord = isMacUserAgent(ua) ? "Meta+KeyW" : "Control+KeyW";

    // Open two right-sidebar tabs: Terminal (Meta+KeyJ) and a file tab (README.md).
    await p.keyboard.press("Meta+KeyJ");
    const sidebar = p.locator("[data-right-sidebar]");
    await expect(sidebar).toBeVisible();
    await expect(sidebar.locator('[data-tab-id="terminal"]')).toBeVisible();

    await p.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: {
            session_key: "local:alpha",
            rel_path: "README.md",
            pin: true,
          },
        }),
      );
    });
    const fileTab = sidebar.locator('[data-tab-id="fs:README.md"]');
    await expect(fileTab).toBeVisible();
    await expect(sidebar.locator("[data-tab-id]")).toHaveCount(2);

    // Focus inside the composer textarea to ensure Cmd+W works from editable targets.
    const composer = p.locator("[data-composer]");
    await composer.click();
    await expect(composer).toBeFocused();

    // First Cmd+W closes only the active right-sidebar tab (README.md), keeping terminal & session open.
    await p.keyboard.press(closeChord);
    await expect(fileTab).toHaveCount(0);
    await expect(sidebar.locator('[data-tab-id="terminal"]')).toBeVisible();
    await expect(alphaRow).toHaveClass(/chosen/);

    // Second Cmd+W closes the last right-sidebar tab (terminal), hiding the sidebar while keeping session open.
    await p.keyboard.press(closeChord);
    await expect(sidebar).toHaveCount(0);
    await expect(alphaRow).toHaveClass(/chosen/);
    expect(
      rpcCalls.filter(
        (r) => r.type === "archive_session" || r.type === "stop_session",
      ),
    ).toHaveLength(0);
  });

  test("Cmd+W with no right-sidebar tab navigates live and stopped transcripts to a same-project draft without archiving, and is a no-op with preventDefault on a draft", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    const rpcCalls = await setupMockBridge(p, [
      {
        session_key: "local:alpha",
        session_id: "alpha",
        host_id: "local",
        title: "Alpha live session",
        project_name: "atlas",
        project_path: "/tmp/atlas",
        activity: {},
        archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "live",
      },
      {
        session_key: "local:beta",
        session_id: "beta",
        host_id: "local",
        title: "Beta stopped session",
        project_name: "beacon",
        project_path: "/tmp/beacon",
        activity: {},
        archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "stopped",
      },
    ]);

    await p.goto("/?pt_token=test");
    const alphaRow = p.locator(".session", { hasText: "Alpha live session" });
    const betaRow = p.locator(".session", { hasText: "Beta stopped session" });
    await expect(alphaRow).toBeVisible();
    await expect(alphaRow).toHaveClass(/chosen/);
    await expect(p.locator("[data-right-sidebar]")).toHaveCount(0);

    const ua = await p.evaluate(() => navigator.platform || navigator.userAgent);
    const isMac = isMacUserAgent(ua);
    const closeChord = isMac ? "Meta+KeyW" : "Control+KeyW";

    // Press Cmd+W on the live session (from inside composer): switches to a new-session draft for atlas.
    const composer = p.locator("[data-composer]");
    await composer.click();
    await expect(composer).toBeFocused();
    await p.keyboard.press(closeChord);

    const chosenDraft = p.locator(".session.chosen");
    await expect(chosenDraft).toContainText("New conversation");
    // Original live session remains intact in sidebar and was not archived or stopped.
    await expect(alphaRow).toBeVisible();
    await expect(alphaRow).not.toHaveClass(/chosen/);
    expect(
      rpcCalls.filter(
        (r) => r.type === "archive_session" || r.type === "stop_session",
      ),
    ).toHaveLength(0);

    const draftCountBefore = await p
      .locator(".session", { hasText: "New conversation" })
      .count();
    expect(draftCountBefore).toBe(1);

    // Pressing Cmd+W again while already on the draft with no right-sidebar tab does nothing AND calls preventDefault().
    const preventedOnDraft = await p.evaluate((mac) => {
      const ev = new KeyboardEvent("keydown", {
        key: "w",
        code: "KeyW",
        metaKey: mac,
        ctrlKey: !mac,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    }, isMac);
    expect(preventedOnDraft).toBe(true);
    await expect(
      p.locator(".session", { hasText: "New conversation" }),
    ).toHaveCount(1);

    // Select the stopped session and press Cmd+W: navigates to a new-session draft for beacon without archiving.
    await betaRow.click();
    await expect(betaRow).toHaveClass(/chosen/);
    await p.keyboard.press(closeChord);

    await expect(p.locator(".session.chosen")).toContainText("New conversation");
    await expect(betaRow).toBeVisible();
    await expect(betaRow).not.toHaveClass(/chosen/);
    expect(
      rpcCalls.filter(
        (r) => r.type === "archive_session" || r.type === "stop_session",
      ),
    ).toHaveLength(0);
  });

  test("RightSidebar tablist roving tabIndex, ArrowLeft/ArrowRight nav, active tabpanel, and preview tab Cmd+Shift+T restore with pulse", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    // Open two pinned tabs and one preview tab.
    await p.locator("[data-toggle-drawer]").click();
    await p.locator('[data-rs-action="files"]').click();
    await p.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", { detail: { rel_path: "README.md", pin: true } }),
      );
      window.dispatchEvent(
        new CustomEvent("pt-open-file", { detail: { rel_path: "preview-note.md" } }),
      );
    });

    // role="tablist" must ONLY be on .rs-tabs (not .rs-tabbar).
    await expect(p.locator(".rs-tabbar")).not.toHaveAttribute("role", "tablist");
    const tablist = p.locator('.rs-tabs[role="tablist"]');
    await expect(tablist).toHaveCount(1);

    // Only one active tabpanel at a time.
    await expect(p.locator('[role="tabpanel"]')).toHaveCount(1);

    const tabs = tablist.locator('[role="tab"]');
    await expect(tabs).toHaveCount(3);

    // Active tab (index 2, preview) has tabIndex=0; inactive tabs have tabIndex=-1.
    await expect(tabs.nth(0)).toHaveAttribute("tabindex", "-1");
    await expect(tabs.nth(1)).toHaveAttribute("tabindex", "-1");
    await expect(tabs.nth(2)).toHaveAttribute("tabindex", "0");

    // Focus active tab and navigate with ArrowLeft / ArrowRight.
    await tabs.nth(2).focus();
    await p.keyboard.press("ArrowLeft");
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(tabs.nth(1)).toHaveAttribute("tabindex", "0");
    await expect(tabs.nth(2)).toHaveAttribute("tabindex", "-1");
    await expect(tabs.nth(1)).toBeFocused();

    await p.keyboard.press("ArrowRight");
    await expect(tabs.nth(2)).toHaveAttribute("aria-selected", "true");
    await expect(tabs.nth(2)).toBeFocused();

    // Close preview tab and restore it via Cmd+Shift+T (or Ctrl+Shift+T) with a visual pulse.
    const previewTab = p.locator('[data-tab-id="fs:preview-note.md"]');
    await expect(previewTab).toHaveAttribute("data-preview", "true");
    await p.locator('[data-tab-close="fs:preview-note.md"]').click();
    await expect(previewTab).toHaveCount(0);

    const ua = await p.evaluate(() => navigator.platform || navigator.userAgent);
    const reopenChord = isMacUserAgent(ua) ? "Meta+Shift+KeyT" : "Control+Shift+KeyT";
    await p.keyboard.press(reopenChord);

    await expect(previewTab).toHaveCount(1);
    await expect(previewTab).toHaveAttribute("data-restored", "true");
    await expect(previewTab).toHaveClass(/rs-tab-restored/);
  });

  test("R80 #4: closing an inactive terminal tab does not steal focus from a surviving tab", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await setupMockBridge(p, [
      {
        session_key: "local:alpha",
        session_id: "alpha",
        host_id: "local",
        title: "Alpha live session",
        project_name: "atlas",
        project_path: "/tmp/atlas",
        activity: {},
        archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "live",
      },
    ]);

    await p.goto("/?pt_token=test");
    await expect(
      p.locator(".session", { hasText: "Alpha live session" }),
    ).toBeVisible();

    // Open Terminal tab, then open Files tab so Terminal is inactive in the background.
    await p.keyboard.press("Meta+KeyJ");
    const sidebar = p.locator("[data-right-sidebar]");
    await expect(sidebar).toBeVisible();
    await expect(sidebar.locator('[data-tab-id="terminal"]')).toBeVisible();

    // Open a file tab so Terminal is inactive in the background.
    await p.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: {
            session_key: "local:alpha",
            rel_path: "README.md",
            pin: true,
          },
        }),
      );
    });
    const fileTab = sidebar.locator('[data-tab-id="fs:README.md"]');
    await expect(fileTab).toBeVisible();
    await expect(sidebar.locator('[data-tab-id="terminal"]')).toBeVisible();

    // Focus an interactive element inside the surviving file tab pane.
    const filePane = sidebar.locator('section[data-pane="fs:README.md"]');
    await expect(filePane).toBeVisible();
    const editBtn = filePane.locator("button").first();
    await editBtn.focus();
    await expect(editBtn).toBeFocused();

    // Close the inactive terminal tab without blurring the surviving tab's focused control
    // (mirrors a background terminal close while editing/filtering in another tab).
    await p.evaluate(() => {
      const closeBtn = document.querySelector<HTMLButtonElement>(
        '[data-tab-close="terminal"]',
      );
      closeBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await expect(sidebar.locator('[data-tab-id="terminal"]')).toHaveCount(0);
    await expect(fileTab).toBeVisible();

    // Wait past requestAnimationFrame so any scheduled composer focus would have run.
    await p.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(editBtn).toBeFocused();
    await expect(p.locator("[data-composer]")).not.toBeFocused();
  });
});

import { test, expect, type WebSocketRoute } from "@playwright/test";

test.describe("Council Track F: Shell, ContextMenu, Workbench, Documents & CSS parity", () => {
  test("empty-state renders 42px draggable workbench-bar above connection banner without double-offsetting", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    await page.setViewportSize({ width: 960, height: 760 });

    let activeWs: WebSocketRoute | null = null;
    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator("[data-session-empty]")).toBeVisible();

    const emptyBar = page.locator(".shell-main > .workbench-bar");
    await expect(emptyBar).toBeVisible();
    await expect(emptyBar).toHaveAttribute("data-tauri-drag-region", "");

    const barBox = await emptyBar.boundingBox();
    expect(barBox).not.toBeNull();
    expect(barBox!.y).toBe(0);
    expect(barBox!.height).toBe(42);

    // Collapse left sidebar and trigger connection banner.
    if (
      (await page.locator(".shell").getAttribute("data-sidebar-open")) ===
      "true"
    ) {
      await page.locator("[data-sidebar-toggle]").click();
    }

    expect(activeWs).not.toBeNull();
    activeWs!.send(JSON.stringify({ unexpected: true }));

    const banner = page.locator("[data-connection-banner]");
    await expect(banner).toBeVisible();
    const bannerBox = await banner.boundingBox();
    expect(bannerBox).not.toBeNull();
    // Sits cleanly right below the 42px bar (8px margin, not 42+8+42 double-offset).
    expect(bannerBox!.y).toBeGreaterThanOrEqual(48);
    expect(bannerBox!.y).toBeLessThanOrEqual(54);
  });

  test("title actions button & right-click open shared session menu with togglePin shortcut, Copy project path, and hidden sidebar New Session button", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 840 });
    await page.goto("/?demo");
    await expect(page.locator(".operator")).toContainText("startup");

    // 1. Project context menu uses sentence-case "Copy project path".
    await page
      .locator('[data-project-group="local:atlas"] [aria-haspopup="menu"]')
      .click();
    await expect(page.locator("[data-copy-project-path] .context-menu-label")).toHaveText(
      "Copy project path",
    );
    await page.keyboard.press("Escape");

    // 2. Collapse left sidebar -> both New session and Quick navigate buttons appear with live shortcut tooltips.
    await page.locator("[data-sidebar-toggle]").click();
    const newSessionBtn = page.locator("[data-topbar-new-session]");
    const quickNavBtn = page.locator("[data-quick-nav]");
    await expect(newSessionBtn).toBeVisible();
    await expect(quickNavBtn).toBeVisible();
    await expect(newSessionBtn).toHaveAttribute(
      "title",
      /^New session \(.+\)$/,
    );
    await expect(quickNavBtn).toHaveAttribute(
      "title",
      /^Quick navigate \(.+\)$/,
    );

    // 3. Session title `…` action button is outside drag capture and opens shared session menu.
    const titleActionsBtn = page.locator("[data-session-title-actions]");
    await expect(titleActionsBtn).toBeVisible();
    const insideDragDeep = await titleActionsBtn.evaluate((el) =>
      Boolean(el.closest('[data-tauri-drag-region="deep"]')),
    );
    expect(insideDragDeep).toBe(false);

    await titleActionsBtn.click();
    const menu = page.locator("[data-session-context-menu]");
    await expect(menu).toBeVisible();
    const pinItem = menu.locator("[data-ctx-toggle-pin]");
    await expect(pinItem.locator(".context-menu-label")).toHaveText("Pin");
    await expect(pinItem.locator(".context-menu-shortcut")).toHaveText(/.+/);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(titleActionsBtn).toBeFocused();

    // 4. Right-click on .wb-bar-head also opens the shared session menu.
    await page.locator(".wb-bar-head").click({ button: "right" });
    await expect(menu).toBeVisible();
    await expect(menu.locator("[data-ctx-rename]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  });

  test("Settings segmented radio groups support roving tabIndex and ArrowRight/ArrowLeft selection", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 840 });

    const prefs: Record<string, unknown> = {
      notifications_turn_mode: "unfocused",
      notifications_permissions_enabled: true,
      notifications_questions_enabled: true,
      notifications_sound: "default",
      prevent_sleep_while_running: false,
    };

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            preferences: { ...prefs },
          });
        }
        if (req.type === "update_preferences") {
          Object.assign(prefs, req.patch ?? req.preferences ?? {});
          return reply({ preferences: { ...prefs } });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator("[data-session-empty]")).toBeVisible();

    // Open Settings -> Appearance.
    await page.locator('.sidebar-footer button[aria-label="Settings"]').click();
    const variantGroup = page.getByRole("radiogroup", { name: "Theme variant" });
    await expect(variantGroup).toBeVisible();

    const autoBtn = variantGroup.locator('[data-theme-variant="auto"]');
    const darkBtn = variantGroup.locator('[data-theme-variant="dark"]');
    const lightBtn = variantGroup.locator('[data-theme-variant="light"]');

    // Verify roving tabIndex: only checked option has tabIndex 0.
    await autoBtn.click();
    await expect(autoBtn).toHaveAttribute("aria-checked", "true");
    await expect(autoBtn).toHaveAttribute("tabindex", "0");
    await expect(darkBtn).toHaveAttribute("tabindex", "-1");
    await expect(lightBtn).toHaveAttribute("tabindex", "-1");

    // ArrowRight moves selection and focus to Dark.
    await autoBtn.focus();
    await page.keyboard.press("ArrowRight");
    await expect(darkBtn).toBeFocused();
    await expect(darkBtn).toHaveAttribute("aria-checked", "true");
    await expect(darkBtn).toHaveAttribute("tabindex", "0");
    await expect(autoBtn).toHaveAttribute("tabindex", "-1");

    // ArrowRight again -> Light.
    await page.keyboard.press("ArrowRight");
    await expect(lightBtn).toBeFocused();
    await expect(lightBtn).toHaveAttribute("aria-checked", "true");
    await expect(lightBtn).toHaveAttribute("tabindex", "0");
    await expect(darkBtn).toHaveAttribute("tabindex", "-1");

    // ArrowLeft -> back to Dark.
    await page.keyboard.press("ArrowLeft");
    await expect(darkBtn).toBeFocused();
    await expect(darkBtn).toHaveAttribute("aria-checked", "true");

    // Switch to Notifications tab -> Turn alerts radio group also uses roving tabIndex + arrows.
    await page.locator('[data-settings-tab="Notifications"]').click();
    const turnGroup = page.getByRole("radiogroup", {
      name: "Turn completion notifications",
    });
    await expect(turnGroup).toBeVisible();
    const offBtn = turnGroup.locator('[data-notif-turn-mode="off"]');
    const unfocusedBtn = turnGroup.locator('[data-notif-turn-mode="unfocused"]');
    const alwaysBtn = turnGroup.locator('[data-notif-turn-mode="always"]');

    await expect(unfocusedBtn).toHaveAttribute("aria-checked", "true");
    await expect(unfocusedBtn).toHaveAttribute("tabindex", "0");
    await expect(offBtn).toHaveAttribute("tabindex", "-1");
    await expect(alwaysBtn).toHaveAttribute("tabindex", "-1");

    await unfocusedBtn.focus();
    await page.keyboard.press("ArrowLeft");
    await expect(offBtn).toBeFocused();
    await expect(offBtn).toHaveAttribute("aria-checked", "true");
    await expect(offBtn).toHaveAttribute("tabindex", "0");
    await expect(unfocusedBtn).toHaveAttribute("tabindex", "-1");
  });

  test("Mark all as read standardized across filter menu and Cmd+K, no duplicate chip button, and CSS parity rules", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 840 });
    await page.goto("/?demo");
    await expect(page.locator(".operator")).toContainText("startup");

    // Filter menu uses shared ContextMenu with role="menuitemradio".
    const trigger = page.locator("[data-sidebar-filter-trigger]");
    await trigger.click();
    const filterMenu = page.locator("[data-sidebar-filter-menu]");
    await expect(filterMenu).toBeVisible();
    await expect(filterMenu).toHaveClass(/context-menu/);
    await expect(filterMenu.locator('[role="menuitemradio"]')).toHaveCount(5);
    await expect(
      filterMenu.locator("[data-clear-all-unreads] .context-menu-label"),
    ).toHaveText("Mark all as read");

    // Select "Waiting" -> chip appears with NO duplicate [data-sidebar-mark-all-read] button.
    await filterMenu.locator('[data-filter-option="waiting"]').click();
    await expect(page.locator("[data-sidebar-active-filter]")).toBeVisible();
    await expect(page.locator("[data-sidebar-mark-all-read]")).toHaveCount(0);

    // Command palette (Cmd+K) uses standardized "Mark all as read" label.
    await page.keyboard.press("Meta+KeyK");
    const palette = page.locator("[data-command-palette]");
    await expect(palette).toBeVisible();
    await palette.getByRole("combobox", { name: "Search" }).fill("Mark all as read");
    await expect(palette.locator('[data-command-id="clearAllUnreads"]')).toContainText(
      "Mark all as read",
    );
    await page.keyboard.press("Escape");

    // CSS checks: font-smoothing on body, user-select: none on chrome surfaces, no blanket button scale on sidebar rows.
    const cssInfo = await page.evaluate(() => {
      const bodyStyle = getComputedStyle(document.body);
      const topbarStyle = getComputedStyle(document.querySelector(".topbar-left")!);
      const sidebarStyle = getComputedStyle(document.querySelector(".sidebar")!);
      const wbBarStyle = getComputedStyle(document.querySelector(".workbench-bar")!);
      return {
        fontSmoothing: bodyStyle.getPropertyValue("-webkit-font-smoothing"),
        topbarSelect:
          topbarStyle.userSelect || topbarStyle.getPropertyValue("-webkit-user-select"),
        sidebarSelect:
          sidebarStyle.userSelect || sidebarStyle.getPropertyValue("-webkit-user-select"),
        wbBarSelect:
          wbBarStyle.userSelect || wbBarStyle.getPropertyValue("-webkit-user-select"),
      };
    });
    expect(cssInfo.fontSmoothing).toBe("antialiased");
    expect(cssInfo.topbarSelect).toBe("none");
    expect(cssInfo.sidebarSelect).toBe("none");
    expect(cssInfo.wbBarSelect).toBe("none");

    // Verify no blanket :where(button:active:not(:disabled)) rule remains in stylesheets.
    const hasBlanketActiveScale = await page.evaluate(() => {
      for (const sheet of Array.from(document.styleSheets)) {
        let rules: CSSRuleList;
        try {
          rules = sheet.cssRules;
        } catch {
          continue;
        }
        for (const rule of Array.from(rules)) {
          if (
            rule instanceof CSSStyleRule &&
            rule.selectorText === ":where(button:active:not(:disabled))"
          ) {
            return true;
          }
        }
      }
      return false;
    });
    expect(hasBlanketActiveScale).toBe(false);
  });

  test("file-alts menu renders via shared ContextMenu with keyboard nav and Escape focus restore", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 840 });

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [
              {
                session_key: "local:s1",
                session_id: "s1",
                host_id: "local",
                title: "Alts Test",
                project_name: "atlas",
                project_path: "/repo/atlas",
                activity: {},
                archive_risk: { requires_double_confirm: false, at_risk_items: [] },
                warm_cache: { state: "unknown_or_cold" },
                lifecycle: "live",
                last_active_at_ms: 1_700_000_000_000,
              },
            ],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return reply({
            session_key: req.session_key,
            header: {
              title: "Alts Test",
              active_model: "Model",
              permission_monitor: "ask",
              active_facet: "execute",
            },
            catalog: { models: [], facets: [], mcp_servers: [] },
            transcript: [
              {
                kind: "turn",
                turn_id: "t-1",
                prompt_id: "p-1",
                generation: 1,
                user_prompt: { text: "Inspect notes.md" },
                pre_answer_prose: [],
                activity_groups: [],
                completion: { state: "completed_collapsed", duration_ms: 400 },
                final_answer_markdown: "See `notes.md`.",
              },
            ],
            interrogatives: [],
            attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
            queued_inputs: [],
            fyi_updates: [],
          });
        }
        if (req.type === "session_evidence") {
          return reply({ entries: [] });
        }
        if (req.type === "fs_read" || req.type === "read_file") {
          return reply({
            rel_path: req.rel_path ?? ".workspaces/a/notes.md",
            content: "# Notes\n",
            size: 8,
            size_bytes: 8,
            truncated: false,
            binary: false,
            mtime_ms: 1,
          });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Inspect notes.md")).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: {
            rel_path: ".workspaces/a/notes.md",
            pin: true,
            resolution: {
              status: "resolved",
              rel_path: ".workspaces/a/notes.md",
              workspace: "a",
              alternatives: [
                { rel_path: ".workspaces/b/notes.md", workspace: "b" },
                { rel_path: "notes.md", workspace: null },
              ],
            },
          },
        }),
      );
    });

    const altsToggle = page.locator("[data-file-alternatives-toggle]");
    await expect(altsToggle).toBeVisible();
    await altsToggle.click();

    const altsMenu = page.locator("[data-file-alternatives-menu]");
    await expect(altsMenu).toBeVisible();
    await expect(altsMenu).toHaveClass(/context-menu/);

    const firstAlt = altsMenu.locator('[data-file-alternative=".workspaces/b/notes.md"]');
    const secondAlt = altsMenu.locator('[data-file-alternative="notes.md"]');
    await expect(firstAlt).toBeFocused();
    await expect(firstAlt.locator('[data-workspace-badge="b"]')).toBeVisible();

    await page.keyboard.press("ArrowDown");
    await expect(secondAlt).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(altsMenu).toHaveCount(0);
    await expect(altsToggle).toBeFocused();
  });
});

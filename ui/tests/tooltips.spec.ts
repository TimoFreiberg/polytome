import { expect, test } from "@playwright/test";

test.describe("FR #20: fast, larger custom hover tooltips", () => {
  test("opens after ~300ms with Codex typography, box metrics, and inline <kbd> shortcut pill", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    // Workbench header button has title="Session overview (⌘E)".
    const overviewBtn = p.locator('button[title="Session overview (⌘E)"]');
    await expect(overviewBtn).toBeVisible();
    const box = await overviewBtn.boundingBox();
    expect(box).not.toBeNull();

    // Move mouse onto the button and measure elapsed time until tooltip appears.
    const start = Date.now();
    await p.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);

    // Should NOT appear immediately on cold hover (300ms delay).
    await p.waitForTimeout(50);
    await expect(p.locator("[data-pt-tooltip]")).toHaveCount(0);

    // Should appear shortly after ~300ms (far faster than native ~1000ms OS delay).
    const tooltip = p.locator("[data-pt-tooltip]");
    await expect(tooltip).toBeVisible({ timeout: 500 });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(270);
    expect(elapsed).toBeLessThan(600);

    await expect(tooltip).toHaveAttribute("role", "tooltip");
    await expect(tooltip.locator(".pt-tooltip-label")).toHaveText(
      "Session overview",
    );
    const kbd = tooltip.locator("kbd.pt-tooltip-kbd");
    await expect(kbd).toBeVisible();
    await expect(kbd).toHaveText("⌘E");

    const styles = await tooltip.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        fontSize: parseFloat(cs.fontSize),
        paddingTop: parseFloat(cs.paddingTop),
        paddingBottom: parseFloat(cs.paddingBottom),
        paddingLeft: parseFloat(cs.paddingLeft),
        paddingRight: parseFloat(cs.paddingRight),
        maxWidth: parseFloat(cs.maxWidth),
        pointerEvents: cs.pointerEvents,
        userSelect: cs.userSelect || cs.webkitUserSelect,
      };
    });
    expect(styles.fontSize).toBeGreaterThanOrEqual(12.5);
    expect(styles.paddingTop).toBe(5);
    expect(styles.paddingBottom).toBe(5);
    expect(styles.paddingLeft).toBe(12);
    expect(styles.paddingRight).toBe(12);
    expect(styles.maxWidth).toBe(320);
    expect(styles.pointerEvents).toBe("auto");
    expect(styles.userSelect).toBe("text");

    // Verify data-tooltip + data-tooltip-shortcut and trailing " · ⌘J" parsing too.
    await p.evaluate(() => {
      const btn = document.createElement("button");
      btn.id = "pt-test-dot-shortcut";
      btn.setAttribute("data-tooltip", "Toggle terminal · ⌘J");
      btn.style.position = "fixed";
      btn.style.left = "400px";
      btn.style.top = "200px";
      btn.style.width = "40px";
      btn.style.height = "30px";
      document.body.appendChild(btn);
    });
    await p.locator("#pt-test-dot-shortcut").hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });
    await expect(tooltip.locator(".pt-tooltip-label")).toHaveText(
      "Toggle terminal",
    );
    await expect(tooltip.locator("kbd.pt-tooltip-kbd")).toHaveText("⌘J");
    await p.evaluate(() =>
      document.getElementById("pt-test-dot-shortcut")?.remove(),
    );
  });

  test("warm-hover skip delay shows adjacent toolbar tooltip immediately within 300ms", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    // Collapse sidebar so [data-quick-nav] is visible in the topbar, then move pointer away before cold-hovering.
    await p.locator("[data-sidebar-toggle]").click();
    await p.mouse.move(640, 420);
    const toggleBtn = p.locator("[data-sidebar-toggle]");
    const quickNavBtn = p.locator("[data-quick-nav]");
    await expect(toggleBtn).toBeVisible();
    await expect(quickNavBtn).toBeVisible();

    const toggleBox = (await toggleBtn.boundingBox())!;
    const quickBox = (await quickNavBtn.boundingBox())!;

    // Cold hover first button and wait for tooltip to open.
    await p.mouse.move(
      toggleBox.x + toggleBox.width / 2,
      toggleBox.y + toggleBox.height / 2,
    );
    const tooltip = p.locator("[data-pt-tooltip]");
    await expect(tooltip).toBeVisible({ timeout: 500 });
    await expect(tooltip).toContainText("Show sidebar");

    // Move to nearby toolbar button within 300ms: tooltip should switch immediately (<100ms).
    const switchStart = Date.now();
    await p.mouse.move(
      quickBox.x + quickBox.width / 2,
      quickBox.y + quickBox.height / 2,
    );
    await expect(tooltip).toContainText("Quick navigate", { timeout: 100 });
    const switchElapsed = Date.now() - switchStart;
    expect(switchElapsed).toBeLessThan(100);
  });

  test("hovering a left-sidebar .session row does not double up with [data-pt-tooltip]", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    const firstRow = p.locator("aside.sidebar .session").first();
    await expect(firstRow).toBeVisible();
    await firstRow.hover();

    // Wait long enough for both FR #29 preview card (450ms) and FR #20 tooltip (300ms).
    await expect(p.locator("[data-session-preview-card]")).toBeVisible({
      timeout: 1200,
    });
    await expect(p.locator("[data-pt-tooltip]")).toHaveCount(0);

    for (const selector of [".archive", ".session-pin"]) {
      const action = p.locator("aside.sidebar .session " + selector).first();
      await action.hover();
      await expect(p.locator("[data-pt-tooltip]")).toBeVisible();
      await expect(p.locator("[data-session-preview-card]")).toHaveCount(0);
    }
  });

  test("suppresses native title while hovered and restores it on mouseleave and click", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    // Collapse sidebar so [data-quick-nav] is visible in the topbar.
    await p.locator("[data-sidebar-toggle]").click();
    const quickNavBtn = p.locator("[data-quick-nav]");
    await expect(quickNavBtn).toHaveAttribute("title", /^Quick navigate \(.+\)$/);

    // Hover: native title is stashed and removed while custom tooltip is shown.
    await quickNavBtn.hover();
    await expect(p.locator("[data-pt-tooltip]")).toBeVisible({ timeout: 500 });
    await expect(quickNavBtn).not.toHaveAttribute("title", /.+/);
    await expect(quickNavBtn).toHaveAttribute(
      "data-pt-title-stash",
      /^Quick navigate \(.+\)$/,
    );

    // Mouseleave: native title is restored cleanly and tooltip disappears.
    await p.mouse.move(640, 420);
    await expect(p.locator("[data-pt-tooltip]")).toHaveCount(0);
    await expect(quickNavBtn).toHaveAttribute("title", /^Quick navigate \(.+\)$/);
    await expect(quickNavBtn).not.toHaveAttribute("data-pt-title-stash", /.+/);

    // Hover sidebar toggle and click: native title is restored and tooltip dismisses immediately.
    const toggleBtn = p.locator("[data-sidebar-toggle]");
    await toggleBtn.hover();
    await expect(p.locator("[data-pt-tooltip]")).toBeVisible({ timeout: 500 });
    await toggleBtn.click();
    await expect(p.locator("[data-pt-tooltip]")).toHaveCount(0);
    await expect(toggleBtn).toHaveAttribute("title", /^Hide sidebar/);
    await expect(toggleBtn).not.toHaveAttribute("data-pt-title-stash", /.+/);
  });

  test("clamps inside viewport near all edges and dismisses on Escape, scroll, and window blur", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    const vw = 1280;
    const vh = 840;
    await p.setViewportSize({ width: vw, height: vh });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    const tooltip = p.locator("[data-pt-tooltip]");

    // 1. Top-left edge: [data-sidebar-toggle] should flip below topbar and clamp >= 8px from left.
    await p.locator("[data-sidebar-toggle]").hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });
    await expect(tooltip).toHaveAttribute("data-placement", "bottom");
    const topLeftBox = (await tooltip.boundingBox())!;
    expect(topLeftBox.x).toBeGreaterThanOrEqual(8);
    expect(topLeftBox.y).toBeGreaterThanOrEqual(8);
    expect(topLeftBox.x + topLeftBox.width).toBeLessThanOrEqual(vw - 8);
    expect(topLeftBox.y + topLeftBox.height).toBeLessThanOrEqual(vh - 8);

    // Dismiss on Escape.
    await p.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);

    // 2. Top-right edge: [data-toggle-drawer] should stay clamped <= vw - 8.
    const drawerBtn = p.locator("[data-toggle-drawer]");
    await expect(drawerBtn).toBeVisible();
    await drawerBtn.hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });
    const topRightBox = (await tooltip.boundingBox())!;
    expect(topRightBox.x).toBeGreaterThanOrEqual(8);
    expect(topRightBox.y).toBeGreaterThanOrEqual(8);
    expect(topRightBox.x + topRightBox.width).toBeLessThanOrEqual(vw - 8);
    expect(topRightBox.y + topRightBox.height).toBeLessThanOrEqual(vh - 8);

    // Dismiss on scroll.
    await p.evaluate(() => {
      window.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    await expect(tooltip).toHaveCount(0);

    // 3. Bottom edge: sidebar footer button should place above and clamp inside viewport.
    const footerBtn = p.locator('aside.sidebar .sidebar-footer button[title="Settings"]');
    await expect(footerBtn).toBeVisible();
    await footerBtn.hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });
    await expect(tooltip).toHaveAttribute("data-placement", "top");
    const bottomBox = (await tooltip.boundingBox())!;
    expect(bottomBox.x).toBeGreaterThanOrEqual(8);
    expect(bottomBox.y).toBeGreaterThanOrEqual(8);
    expect(bottomBox.x + bottomBox.width).toBeLessThanOrEqual(vw - 8);
    expect(bottomBox.y + bottomBox.height).toBeLessThanOrEqual(vh - 8);

    // Dismiss on window blur.
    await p.evaluate(() => {
      window.dispatchEvent(new Event("blur"));
    });
    await expect(tooltip).toHaveCount(0);
  });

  test("minimap hover and keyboard focus keep accessible name and preview without creating a second tooltip", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });

    const turns = [
      {
        kind: "turn",
        turn_id: "t-1",
        generation: 1,
        prompt_id: "p-1",
        user_prompt: { text: "First prompt for minimap check", images_count: 0 },
        activity_groups: [],
        pre_answer_prose: [],
        final_answer_markdown: "First answer body.",
        completion: {
          state: "completed",
          started_at_ms: 1_700_000_000_000,
          ended_at_ms: 1_700_000_001_000,
          duration_ms: 1000,
        },
        started_at_ms: 1_700_000_000_000,
        ended_at_ms: 1_700_000_001_000,
      },
      {
        kind: "turn",
        turn_id: "t-2",
        generation: 1,
        prompt_id: "p-2",
        user_prompt: { text: "Second prompt for minimap check", images_count: 0 },
        activity_groups: [],
        pre_answer_prose: [],
        final_answer_markdown: "Second answer body.",
        completion: {
          state: "completed",
          started_at_ms: 1_700_000_002_000,
          ended_at_ms: 1_700_000_003_000,
          duration_ms: 1000,
        },
        started_at_ms: 1_700_000_002_000,
        ended_at_ms: 1_700_000_003_000,
      },
    ];

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        let data: unknown = { applied: true };
        if (req.type === "get_bootstrap") {
          data = {
            sessions: [
              {
                session_key: "local:minimap",
                host_id: "local",
                remote_host_label: null,
                session_id: "s-minimap",
                project_path: "/tmp/minimap-demo",
                project_name: "minimap-demo",
                title: "Minimap Tooltip Check",
                starred: false,
                lifecycle: "live",
                activity: {
                  turn_in_flight: false,
                  active_job_count: 0,
                  active_service_count: 0,
                  waiting_interrogative: null,
                  unread_completion: false,
                  discreet_error: null,
                },
                warm_cache: { state: "unknown" },
                archive_risk: {
                  requires_double_confirm: false,
                  at_risk_items: [],
                },
              },
            ],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            themes: [],
            client_store: {
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
              preferences: { keymap_overrides: {}, ssh_hosts: [] },
            },
          };
        } else if (req.type === "subscribe_session") {
          data = {
            session_key: "local:minimap",
            daemon_epoch: "epoch-1",
            cursor: "1",
            header: {
              title: "Minimap Tooltip Check",
              title_is_manual: false,
              starred: false,
              cwd: "/tmp/minimap-demo",
              project_cwd: "/tmp/minimap-demo",
              active_facet: "execute",
              active_model: "gpt-5.4",
              model_options: {},
              permission_monitor: "ask",
              notification_autodrain: false,
            },
            transcript: turns,
            has_older_history: false,
            oldest_history_token: null,
            interrogatives: [],
            fyi_updates: [],
            queued_inputs: [],
            attached: {
              jobs: [],
              todos: [],
              surfaces: [],
              flags: [],
              artifacts: [],
            },
            catalog: {
              catalog_revision: "1",
              context_clear_disabled: false,
              models: [],
              model_groups: [],
              facets: [],
              skills: [],
              subagents: [],
              mcp_servers: [],
              plugins: [],
            },
          };
        } else if (req.type === "session_evidence") {
          data = { session_key: "local:minimap", entries: [] };
        }
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      });
    });

    await p.goto("/");
    const minimapButtons = p.locator(".minimap button");
    await expect(minimapButtons).toHaveCount(2);

    const firstBtn = minimapButtons.nth(0);
    const secondBtn = minimapButtons.nth(1);

    // Accessible name is retained and redundant title attribute is absent.
    await expect(firstBtn).toHaveAttribute(
      "aria-label",
      "Jump to First prompt for minimap check",
    );
    await expect(secondBtn).toHaveAttribute(
      "aria-label",
      "Jump to Second prompt for minimap check",
    );
    expect(await firstBtn.getAttribute("title")).toBeNull();
    expect(await secondBtn.getAttribute("title")).toBeNull();

    // Hover: shows custom minimap preview, never creates [data-pt-tooltip] or title.
    await firstBtn.hover();
    await expect(p.locator("[data-minimap-preview]")).toBeVisible();
    await expect(p.locator("[data-minimap-preview]")).toContainText(
      "First prompt for minimap check",
    );
    const geom = await p.evaluate(() => {
      const stage = document.querySelector(".chat-stage")!.getBoundingClientRect();
      const minimap = document.querySelector(".minimap")!.getBoundingClientRect();
      const preview = document.querySelector("[data-minimap-preview]")!.getBoundingClientRect();
      const turn = document.querySelector(".thread article[data-turn]")!.getBoundingClientRect();
      return { stage, minimap, preview, turn };
    });
    // Minimap sits on the left edge of .chat-stage, preview opens to its right, and neither overlaps .thread content.
    expect(Math.round(geom.minimap.left - geom.stage.left)).toBe(7);
    expect(geom.minimap.left - geom.stage.left).toBeLessThan(geom.stage.right - geom.minimap.right);
    expect(Math.round(geom.preview.left - geom.stage.left)).toBe(28);
    expect(geom.preview.left).toBeGreaterThan(geom.minimap.left);
    expect(geom.minimap.right).toBeLessThanOrEqual(geom.turn.left);
    await p.waitForTimeout(250);
    await expect(p.locator("[data-pt-tooltip]")).toHaveCount(0);
    expect(await firstBtn.getAttribute("title")).toBeNull();

    // Narrow viewport: minimap still clears .thread content without overlapping text.
    await p.setViewportSize({ width: 640, height: 720 });
    const narrowGeom = await p.evaluate(() => {
      const minimap = document.querySelector(".minimap")!.getBoundingClientRect();
      const turn = document.querySelector(".thread article[data-turn]")!.getBoundingClientRect();
      return { minimap, turn };
    });
    expect(narrowGeom.minimap.right).toBeLessThanOrEqual(narrowGeom.turn.left);
    await p.setViewportSize({ width: 1280, height: 720 });

    // Move mouse away so preview closes before testing keyboard focus.
    await p.mouse.move(640, 420);
    await expect(p.locator("[data-minimap-preview]")).toHaveCount(0);

    // Keyboard focus: trigger keyboard modality then focus second minimap button.
    await p.keyboard.press("Shift");
    await secondBtn.focus();
    await expect(secondBtn).toBeFocused();
    await expect(p.locator("[data-minimap-preview]")).toBeVisible();
    await expect(p.locator("[data-minimap-preview]")).toContainText(
      "Second prompt for minimap check",
    );
    await p.waitForTimeout(250);
    await expect(p.locator("[data-pt-tooltip]")).toHaveCount(0);
    expect(await secondBtn.getAttribute("title")).toBeNull();
  });

  test("maintains stable tooltip id, role, and aria-describedby token lifecycle preserving pre-existing tokens", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    await p.evaluate(() => {
      const host = document.createElement("div");
      host.id = "pt-a11y-fixture";
      host.style.position = "fixed";
      host.style.left = "360px";
      host.style.top = "220px";
      host.style.display = "flex";
      host.style.gap = "16px";
      host.style.zIndex = "9999";

      const withDesc = document.createElement("button");
      withDesc.id = "pt-a11y-with-desc";
      withDesc.textContent = "With desc";
      withDesc.setAttribute("title", "Described trigger");
      withDesc.setAttribute("aria-describedby", "hint-one hint-two");

      const plain = document.createElement("button");
      plain.id = "pt-a11y-plain";
      plain.textContent = "Plain";
      plain.setAttribute("title", "Plain trigger");

      host.append(withDesc, plain);
      document.body.appendChild(host);
    });

    const withDesc = p.locator("#pt-a11y-with-desc");
    const plain = p.locator("#pt-a11y-plain");
    const tooltip = p.locator("[data-pt-tooltip]");

    // Cold hover: while pending, aria-describedby must remain untouched.
    await withDesc.hover();
    await p.waitForTimeout(40);
    await expect(tooltip).toHaveCount(0);
    await expect(withDesc).toHaveAttribute(
      "aria-describedby",
      "hint-one hint-two",
    );

    // Once visible: tooltip has role="tooltip" and a stable non-empty id, appended to aria-describedby.
    await expect(tooltip).toBeVisible({ timeout: 500 });
    await expect(tooltip).toHaveAttribute("role", "tooltip");
    const firstId = await tooltip.getAttribute("id");
    expect(firstId).toBeTruthy();
    await expect(withDesc).toHaveAttribute(
      "aria-describedby",
      `hint-one hint-two ${firstId}`,
    );

    // On close: only the tooltip token is removed; pre-existing tokens remain intact.
    await p.mouse.move(640, 420);
    await expect(tooltip).toHaveCount(0);
    await expect(withDesc).toHaveAttribute(
      "aria-describedby",
      "hint-one hint-two",
    );

    // Plain trigger without pre-existing aria-describedby gets the same stable id while open
    // and removes the aria-describedby attribute completely on close.
    await plain.hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });
    const secondId = await tooltip.getAttribute("id");
    expect(secondId).toBe(firstId);
    await expect(plain).toHaveAttribute("aria-describedby", firstId!);

    await p.mouse.move(640, 420);
    await expect(tooltip).toHaveCount(0);
    expect(await plain.getAttribute("aria-describedby")).toBeNull();

    await p.evaluate(() =>
      document.getElementById("pt-a11y-fixture")?.remove(),
    );
  });

  test("observes author title updates and clearing while pending and while open, preserving updated title on restore", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    await p.evaluate(() => {
      const btn = document.createElement("button");
      btn.id = "pt-title-mut";
      btn.textContent = "Dynamic title";
      btn.setAttribute("title", "Initial label");
      btn.setAttribute("aria-describedby", "keep-desc");
      btn.style.position = "fixed";
      btn.style.left = "420px";
      btn.style.top = "240px";
      btn.style.zIndex = "9999";
      document.body.appendChild(btn);
    });

    const btn = p.locator("#pt-title-mut");
    const tooltip = p.locator("[data-pt-tooltip]");

    // 1. Update title while open -> tooltip text updates live, native title stays suppressed,
    // and the new author title is restored on close.
    await btn.hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });
    await expect(tooltip.locator(".pt-tooltip-label")).toHaveText(
      "Initial label",
    );
    expect(await btn.getAttribute("title")).toBe("");

    await p.evaluate(() => {
      const el = document.getElementById("pt-title-mut")!;
      el.setAttribute("title", "Updated live label (⌘S)");
    });
    await expect(tooltip.locator(".pt-tooltip-label")).toHaveText(
      "Updated live label",
    );
    await expect(tooltip.locator("kbd.pt-tooltip-kbd")).toHaveText("⌘S");
    expect(await btn.getAttribute("title")).toBe("");

    await p.mouse.move(640, 420);
    await expect(tooltip).toHaveCount(0);
    await expect(btn).toHaveAttribute("title", "Updated live label (⌘S)");
    expect(await btn.getAttribute("data-pt-title-stash")).toBeNull();
    await expect(btn).toHaveAttribute("aria-describedby", "keep-desc");

    // 2. Clear title to empty while open -> closes tooltip, removes tooltip token, leaves empty title.
    await btn.hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });
    await p.evaluate(() => {
      const el = document.getElementById("pt-title-mut")!;
      el.setAttribute("title", "");
    });
    await expect(tooltip).toHaveCount(0);
    await expect(btn).toHaveAttribute("title", "");
    expect(await btn.getAttribute("data-pt-title-stash")).toBeNull();
    await expect(btn).toHaveAttribute("aria-describedby", "keep-desc");

    // Wait past warm window so next hover is cold (pending).
    await p.mouse.move(640, 420);
    await p.waitForTimeout(350);

    // 3. Replace title while pending -> opens with replacement and restores replacement on close.
    await p.evaluate(() => {
      const el = document.getElementById("pt-title-mut")!;
      el.setAttribute("title", "Before pending");
    });
    await btn.hover();
    await p.waitForTimeout(40);
    await expect(tooltip).toHaveCount(0);
    await p.evaluate(() => {
      const el = document.getElementById("pt-title-mut")!;
      el.setAttribute("title", "Replaced while pending");
    });
    await expect(tooltip).toBeVisible({ timeout: 500 });
    await expect(tooltip.locator(".pt-tooltip-label")).toHaveText(
      "Replaced while pending",
    );

    await p.mouse.move(640, 420);
    await expect(tooltip).toHaveCount(0);
    await expect(btn).toHaveAttribute("title", "Replaced while pending");

    // 4. Clear title to empty while pending -> cancels open timer and leaves empty title.
    await p.waitForTimeout(350);
    await btn.hover();
    await p.waitForTimeout(40);
    await p.evaluate(() => {
      const el = document.getElementById("pt-title-mut")!;
      el.setAttribute("title", "");
    });
    await p.waitForTimeout(250);
    await expect(tooltip).toHaveCount(0);
    await expect(btn).toHaveAttribute("title", "");
    expect(await btn.getAttribute("data-pt-title-stash")).toBeNull();

    await p.evaluate(() => document.getElementById("pt-title-mut")?.remove());
  });

  test("cleans up cleanly when a pending or open target is removed from the DOM", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    // 1. Ancestor removal while open.
    await p.evaluate(() => {
      const wrap = document.createElement("div");
      wrap.id = "pt-rm-open-wrap";
      wrap.style.position = "fixed";
      wrap.style.left = "420px";
      wrap.style.top = "260px";
      wrap.style.zIndex = "9999";

      const btn = document.createElement("button");
      btn.id = "pt-rm-open";
      btn.textContent = "Remove open";
      btn.setAttribute("title", "Removable open tooltip");
      btn.setAttribute("aria-describedby", "persisted-desc");
      wrap.appendChild(btn);
      document.body.appendChild(wrap);
      (window as unknown as Record<string, unknown>).__ptRmOpen = btn;
    });

    const tooltip = p.locator("[data-pt-tooltip]");
    await p.locator("#pt-rm-open").hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });
    const tipId = await tooltip.getAttribute("id");
    expect(tipId).toBeTruthy();

    await p.evaluate(() => {
      document.getElementById("pt-rm-open-wrap")?.remove();
    });
    await expect(tooltip).toHaveCount(0);

    const openState = await p.evaluate(() => {
      const btn = (window as unknown as Record<string, HTMLElement>)
        .__ptRmOpen;
      delete (window as unknown as Record<string, unknown>).__ptRmOpen;
      return {
        isConnected: btn.isConnected,
        title: btn.getAttribute("title"),
        stash: btn.getAttribute("data-pt-title-stash"),
        describedBy: btn.getAttribute("aria-describedby"),
      };
    });
    expect(openState).toEqual({
      isConnected: false,
      title: "Removable open tooltip",
      stash: null,
      describedBy: "persisted-desc",
    });

    // Wait past warm window before testing pending removal.
    await p.mouse.move(640, 420);
    await p.waitForTimeout(350);

    // 2. Direct removal while pending.
    await p.evaluate(() => {
      const btn = document.createElement("button");
      btn.id = "pt-rm-pending";
      btn.textContent = "Remove pending";
      btn.setAttribute("title", "Removable pending tooltip");
      btn.style.position = "fixed";
      btn.style.left = "420px";
      btn.style.top = "260px";
      btn.style.zIndex = "9999";
      document.body.appendChild(btn);
      (window as unknown as Record<string, unknown>).__ptRmPending = btn;
    });

    await p.locator("#pt-rm-pending").hover();
    await p.waitForTimeout(40);
    await p.evaluate(() => {
      document.getElementById("pt-rm-pending")?.remove();
    });
    await p.waitForTimeout(250);
    await expect(tooltip).toHaveCount(0);

    const pendingState = await p.evaluate(() => {
      const btn = (window as unknown as Record<string, HTMLElement>)
        .__ptRmPending;
      delete (window as unknown as Record<string, unknown>).__ptRmPending;
      return {
        isConnected: btn.isConnected,
        title: btn.getAttribute("title"),
        stash: btn.getAttribute("data-pt-title-stash"),
        describedBy: btn.getAttribute("aria-describedby"),
      };
    });
    expect(pendingState).toEqual({
      isConnected: false,
      title: "Removable pending tooltip",
      stash: null,
      describedBy: null,
    });
  });

  test("rapid retargeting and Escape dismissal leave no stale timers, leaked aria-describedby, or lost title", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    await p.evaluate(() => {
      const wrap = document.createElement("div");
      wrap.id = "pt-retarget-wrap";
      wrap.style.position = "fixed";
      wrap.style.left = "360px";
      wrap.style.top = "260px";
      wrap.style.display = "flex";
      wrap.style.gap = "12px";
      wrap.style.zIndex = "9999";

      const specs = [
        { id: "pt-rt-a", title: "Trigger A", desc: "desc-a" },
        { id: "pt-rt-b", title: "Trigger B", desc: "desc-b" },
        { id: "pt-rt-c", title: "Trigger C", desc: null },
      ];
      for (const spec of specs) {
        const btn = document.createElement("button");
        btn.id = spec.id;
        btn.textContent = spec.title;
        btn.setAttribute("title", spec.title);
        if (spec.desc) btn.setAttribute("aria-describedby", spec.desc);
        wrap.appendChild(btn);
      }
      document.body.appendChild(wrap);
    });

    const a = p.locator("#pt-rt-a");
    const b = p.locator("#pt-rt-b");
    const c = p.locator("#pt-rt-c");
    const tooltip = p.locator("[data-pt-tooltip]");

    const boxA = (await a.boundingBox())!;
    const boxB = (await b.boundingBox())!;
    const boxC = (await c.boundingBox())!;

    // 1. Rapid retarget while pending: A -> B -> C before 300ms delay completes.
    await p.mouse.move(boxA.x + boxA.width / 2, boxA.y + boxA.height / 2);
    await p.waitForTimeout(30);
    await p.mouse.move(boxB.x + boxB.width / 2, boxB.y + boxB.height / 2);
    await p.waitForTimeout(30);
    await p.mouse.move(boxC.x + boxC.width / 2, boxC.y + boxC.height / 2);

    await expect(tooltip).toBeVisible({ timeout: 500 });
    await expect(tooltip.locator(".pt-tooltip-label")).toHaveText("Trigger C");
    const tipId = (await tooltip.getAttribute("id"))!;
    expect(tipId).toBeTruthy();

    // Previous pending triggers must be fully restored and never have leaked aria-describedby.
    await expect(a).toHaveAttribute("title", "Trigger A");
    expect(await a.getAttribute("data-pt-title-stash")).toBeNull();
    await expect(a).toHaveAttribute("aria-describedby", "desc-a");

    await expect(b).toHaveAttribute("title", "Trigger B");
    expect(await b.getAttribute("data-pt-title-stash")).toBeNull();
    await expect(b).toHaveAttribute("aria-describedby", "desc-b");

    await expect(c).toHaveAttribute("aria-describedby", tipId);

    // 2. Rapid retarget while open: C -> A -> B.
    await p.mouse.move(boxA.x + boxA.width / 2, boxA.y + boxA.height / 2);
    await p.mouse.move(boxB.x + boxB.width / 2, boxB.y + boxB.height / 2);

    await expect(tooltip).toBeVisible({ timeout: 200 });
    await expect(tooltip.locator(".pt-tooltip-label")).toHaveText("Trigger B");

    await expect(c).toHaveAttribute("title", "Trigger C");
    expect(await c.getAttribute("data-pt-title-stash")).toBeNull();
    expect(await c.getAttribute("aria-describedby")).toBeNull();

    await expect(a).toHaveAttribute("title", "Trigger A");
    expect(await a.getAttribute("data-pt-title-stash")).toBeNull();
    await expect(a).toHaveAttribute("aria-describedby", "desc-a");

    await expect(b).toHaveAttribute("aria-describedby", `desc-b ${tipId}`);
    expect(await b.getAttribute("title")).toBe("");

    // 3. Escape key dismissal restores title and removes only tooltip token from aria-describedby.
    await p.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);
    await expect(b).toHaveAttribute("title", "Trigger B");
    expect(await b.getAttribute("data-pt-title-stash")).toBeNull();
    await expect(b).toHaveAttribute("aria-describedby", "desc-b");

    await p.evaluate(() =>
      document.getElementById("pt-retarget-wrap")?.remove(),
    );
  });

  test("author removeAttribute('title') while pending or open dismisses cleanly without restoring title", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    await p.evaluate(() => {
      const btn = document.createElement("button");
      btn.id = "pt-title-remove";
      btn.textContent = "Removable title";
      btn.setAttribute("title", "Will be removed");
      btn.setAttribute("aria-describedby", "keep-after-remove");
      btn.style.position = "fixed";
      btn.style.left = "420px";
      btn.style.top = "260px";
      btn.style.zIndex = "9999";
      document.body.appendChild(btn);
    });

    const btn = p.locator("#pt-title-remove");
    const tooltip = p.locator("[data-pt-tooltip]");

    // 1. Open tooltip: native tooltip is suppressed via empty title="" while hovered.
    await btn.hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });
    const tipId = (await tooltip.getAttribute("id"))!;
    expect(tipId).toBeTruthy();
    await expect(btn).toHaveAttribute("title", "");
    await expect(btn).toHaveAttribute("data-pt-title-stash", "Will be removed");
    await expect(btn).toHaveAttribute(
      "aria-describedby",
      `keep-after-remove ${tipId}`,
    );

    // Author calls removeAttribute("title") while open -> immediately dismisses, cleans up
    // aria-describedby, drops stash, and never restores title (even after Escape & pointerleave).
    await p.evaluate(() => {
      document.getElementById("pt-title-remove")!.removeAttribute("title");
    });
    await expect(tooltip).toHaveCount(0);
    await expect(btn).toHaveAttribute("aria-describedby", "keep-after-remove");
    expect(await btn.getAttribute("title")).toBeNull();
    expect(await btn.getAttribute("data-pt-title-stash")).toBeNull();

    await p.keyboard.press("Escape");
    await p.mouse.move(640, 420);
    await expect(tooltip).toHaveCount(0);
    expect(await btn.getAttribute("title")).toBeNull();
    expect(await btn.getAttribute("data-pt-title-stash")).toBeNull();
    await expect(btn).toHaveAttribute("aria-describedby", "keep-after-remove");

    // Wait past warm window so next hover is cold (pending).
    await p.waitForTimeout(350);

    // 2. Author calls removeAttribute("title") while pending -> cancels timer, never opens,
    // and never restores title (even after Escape & pointerleave).
    await p.evaluate(() => {
      document
        .getElementById("pt-title-remove")!
        .setAttribute("title", "Pending removal");
    });
    await btn.hover();
    await p.waitForTimeout(40);
    await expect(tooltip).toHaveCount(0);
    await expect(btn).toHaveAttribute("title", "");

    await p.evaluate(() => {
      document.getElementById("pt-title-remove")!.removeAttribute("title");
    });
    await p.waitForTimeout(250);
    await expect(tooltip).toHaveCount(0);
    expect(await btn.getAttribute("title")).toBeNull();
    expect(await btn.getAttribute("data-pt-title-stash")).toBeNull();
    await expect(btn).toHaveAttribute("aria-describedby", "keep-after-remove");

    await p.keyboard.press("Escape");
    await p.mouse.move(640, 420);
    expect(await btn.getAttribute("title")).toBeNull();
    expect(await btn.getAttribute("data-pt-title-stash")).toBeNull();
    await expect(btn).toHaveAttribute("aria-describedby", "keep-after-remove");

    await p.evaluate(() =>
      document.getElementById("pt-title-remove")?.remove(),
    );
  });

  test("synchronous title clear/removal + DOM removal while pending or open does not reinstate stale title on reinsertion", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    const tooltip = p.locator("[data-pt-tooltip]");

    // Helper to create a button in the DOM and store a reference on window.
    async function mountBtn(id: string, title: string, desc: string) {
      await p.evaluate(
        ({ id, title, desc }) => {
          const btn = document.createElement("button");
          btn.id = id;
          btn.textContent = id;
          btn.setAttribute("title", title);
          btn.setAttribute("aria-describedby", desc);
          btn.style.position = "fixed";
          btn.style.left = "420px";
          btn.style.top = "260px";
          btn.style.zIndex = "9999";
          document.body.appendChild(btn);
          (window as unknown as Record<string, HTMLElement>)[`__${id}`] = btn;
        },
        { id, title, desc },
      );
    }

    // 1. Open: synchronous el.title = ""; el.remove(); then reinsert.
    await mountBtn("pt-sync-open-clear", "Stale open clear", "keep-1");
    await p.locator("#pt-sync-open-clear").hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });

    await p.evaluate(() => {
      const btn = (window as unknown as Record<string, HTMLElement>)
        .__pt_sync_open_clear ??
        document.getElementById("pt-sync-open-clear")!;
      btn.title = "";
      btn.remove();
    });
    await expect(tooltip).toHaveCount(0);

    // Reinsert into DOM and verify stale title was NOT reinstated.
    await p.evaluate(() => {
      const btn = (window as unknown as Record<string, HTMLElement>)[
        "__pt-sync-open-clear"
      ];
      document.body.appendChild(btn);
    });
    const openClearBtn = p.locator("#pt-sync-open-clear");
    await expect(openClearBtn).toHaveAttribute("title", "");
    expect(await openClearBtn.getAttribute("data-pt-title-stash")).toBeNull();
    await expect(openClearBtn).toHaveAttribute("aria-describedby", "keep-1");
    await p.evaluate(() => {
      document.getElementById("pt-sync-open-clear")?.remove();
      delete (window as unknown as Record<string, unknown>)[
        "__pt-sync-open-clear"
      ];
    });

    // Wait past warm window before pending test.
    await p.mouse.move(640, 420);
    await p.waitForTimeout(350);

    // 2. Pending: synchronous el.title = ""; el.remove(); then reinsert.
    await mountBtn("pt-sync-pend-clear", "Stale pending clear", "keep-2");
    await p.locator("#pt-sync-pend-clear").hover();
    await p.waitForTimeout(40);
    await expect(tooltip).toHaveCount(0);

    await p.evaluate(() => {
      const btn = document.getElementById("pt-sync-pend-clear")!;
      btn.title = "";
      btn.remove();
    });
    await p.waitForTimeout(250);
    await expect(tooltip).toHaveCount(0);

    await p.evaluate(() => {
      const btn = (window as unknown as Record<string, HTMLElement>)[
        "__pt-sync-pend-clear"
      ];
      document.body.appendChild(btn);
    });
    const pendClearBtn = p.locator("#pt-sync-pend-clear");
    await expect(pendClearBtn).toHaveAttribute("title", "");
    expect(await pendClearBtn.getAttribute("data-pt-title-stash")).toBeNull();
    await expect(pendClearBtn).toHaveAttribute("aria-describedby", "keep-2");
    await p.evaluate(() => {
      document.getElementById("pt-sync-pend-clear")?.remove();
      delete (window as unknown as Record<string, unknown>)[
        "__pt-sync-pend-clear"
      ];
    });

    // 3. Open: synchronous el.removeAttribute("title"); el.remove(); then reinsert.
    await p.mouse.move(640, 420);
    await p.waitForTimeout(350);
    await mountBtn("pt-sync-open-rm", "Stale open remove", "keep-3");
    await p.locator("#pt-sync-open-rm").hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });

    await p.evaluate(() => {
      const btn = document.getElementById("pt-sync-open-rm")!;
      btn.removeAttribute("title");
      btn.remove();
    });
    await expect(tooltip).toHaveCount(0);

    await p.evaluate(() => {
      const btn = (window as unknown as Record<string, HTMLElement>)[
        "__pt-sync-open-rm"
      ];
      document.body.appendChild(btn);
    });
    const openRmBtn = p.locator("#pt-sync-open-rm");
    expect(await openRmBtn.getAttribute("title")).toBeNull();
    expect(await openRmBtn.getAttribute("data-pt-title-stash")).toBeNull();
    await expect(openRmBtn).toHaveAttribute("aria-describedby", "keep-3");
    await p.evaluate(() => {
      document.getElementById("pt-sync-open-rm")?.remove();
      delete (window as unknown as Record<string, unknown>)[
        "__pt-sync-open-rm"
      ];
    });

    // 4. Pending: synchronous el.removeAttribute("title"); el.remove(); then reinsert.
    await p.mouse.move(640, 420);
    await p.waitForTimeout(350);
    await mountBtn("pt-sync-pend-rm", "Stale pending remove", "keep-4");
    await p.locator("#pt-sync-pend-rm").hover();
    await p.waitForTimeout(40);
    await expect(tooltip).toHaveCount(0);

    await p.evaluate(() => {
      const btn = document.getElementById("pt-sync-pend-rm")!;
      btn.removeAttribute("title");
      btn.remove();
    });
    await p.waitForTimeout(250);
    await expect(tooltip).toHaveCount(0);

    await p.evaluate(() => {
      const btn = (window as unknown as Record<string, HTMLElement>)[
        "__pt-sync-pend-rm"
      ];
      document.body.appendChild(btn);
    });
    const pendRmBtn = p.locator("#pt-sync-pend-rm");
    expect(await pendRmBtn.getAttribute("title")).toBeNull();
    expect(await pendRmBtn.getAttribute("data-pt-title-stash")).toBeNull();
    await expect(pendRmBtn).toHaveAttribute("aria-describedby", "keep-4");
    await p.evaluate(() => {
      document.getElementById("pt-sync-pend-rm")?.remove();
      delete (window as unknown as Record<string, unknown>)[
        "__pt-sync-pend-rm"
      ];
    });
  });

  test("summary tooltip portals into .shell outside .thread-wrap and aligns with trigger", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    const longCmd =
      "ssh timos-mac-mini 'ls -la ~/src/polytome && echo \"--- TARGET FILE ---\" && tail -n 80 ~/src/polytome/README.md && cargo test --workspace --exclude pt-tauri'";
    const session = {
      session_key: "local:a",
      session_id: "a",
      host_id: "local",
      title: "Portal check",
      project_name: "atlas",
      activity: {},
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
      warm_cache: { state: "unknown_or_cold" },
      lifecycle: "live",
    };
    const shellTurn = {
      kind: "turn",
      turn_id: "t-shell",
      prompt_id: "p-shell",
      generation: 1,
      user_prompt: { text: "Check summary tooltip portal" },
      pre_answer_prose: [],
      activity_groups: [
        {
          group_id: "g-shell",
          kind: "shell",
          label: longCmd,
          in_progress: false,
          items: [
            {
              tool_name: "shell_exec",
              tool_use_id: "sh-1",
              category: "shell",
              input_json: { command: longCmd },
              summary_label: longCmd,
              status: "ok",
              output_text: "ok",
            },
          ],
        },
      ],
      completion: { state: "completed_collapsed", duration_ms: 4000 },
      final_answer_markdown: "Done.",
    };

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const { req, id } = JSON.parse(String(m));
        let data: unknown = { applied: true, saved: true };
        if (req.type === "get_bootstrap") {
          data = {
            sessions: [session],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          };
        } else if (req.type === "subscribe_session") {
          data = {
            session_key: "local:a",
            header: {
              active_model: "Model",
              permission_monitor: "ask",
              active_facet: "execute",
            },
            catalog: { models: [], facets: [], mcp_servers: [] },
            transcript: [shellTurn],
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
        }
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      });
    });

    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?pt_token=test");

    await p.locator(".duration").click();
    const trigger = p.locator("details.group > summary.tool-summary");
    await expect(trigger).toBeVisible();
    await trigger.hover();

    const tip = p.locator("[data-summary-tooltip]");
    await expect(tip).toBeVisible({ timeout: 1000 });
    await expect(tip).toContainText("cargo test --workspace --exclude pt-tauri");

    const info = await tip.evaluate((el) => {
      const triggerEl = document.querySelector<HTMLElement>(
        "details.group > summary.tool-summary",
      )!;
      const wrapEl = document.querySelector<HTMLElement>(".thread-wrap")!;
      const tipRect = el.getBoundingClientRect();
      const triggerRect = triggerEl.getBoundingClientRect();
      const wrapRect = wrapEl.getBoundingClientRect();
      const above = triggerRect.top > 180;
      const expectedLeft = Math.max(
        12,
        Math.min(triggerRect.left, window.innerWidth - 520),
      );
      return {
        inShell: !!el.closest(".shell"),
        inThreadWrap: !!el.closest(".thread-wrap"),
        above,
        tipLeft: tipRect.left,
        tipTop: tipRect.top,
        tipBottom: tipRect.bottom,
        expectedLeft,
        triggerTop: triggerRect.top,
        triggerBottom: triggerRect.bottom,
        wrapLeft: wrapRect.left,
        wrapTop: wrapRect.top,
      };
    });

    expect(info.inShell).toBe(true);
    expect(info.inThreadWrap).toBe(false);
    // Sanity check that .thread-wrap is actually offset from viewport origin.
    expect(info.wrapLeft).toBeGreaterThan(100);
    expect(info.wrapTop).toBeGreaterThan(20);
    expect(Math.abs(info.tipLeft - info.expectedLeft)).toBeLessThanOrEqual(2);
    if (info.above) {
      expect(
        Math.abs(info.tipBottom - (info.triggerTop - 6)),
      ).toBeLessThanOrEqual(2);
    } else {
      expect(
        Math.abs(info.tipTop - (info.triggerBottom + 6)),
      ).toBeLessThanOrEqual(2);
    }
  });

  test("hovering onto .pt-tooltip keeps it open, allows selecting text, and dismisses on leave, Escape, or outside click", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    await p.evaluate(() => {
      const btn = document.createElement("button");
      btn.id = "pt-copyable-tip-trigger";
      btn.textContent = "Inspect path";
      btn.setAttribute(
        "title",
        "/Users/timo/sessions-v1/abc/scratch/report.md (⌘K)",
      );
      btn.style.position = "fixed";
      btn.style.left = "420px";
      btn.style.top = "260px";
      btn.style.zIndex = "9999";
      document.body.appendChild(btn);
    });

    const trigger = p.locator("#pt-copyable-tip-trigger");
    const tooltip = p.locator("[data-pt-tooltip]");
    const label = tooltip.locator(".pt-tooltip-label");
    const kbd = tooltip.locator("kbd.pt-tooltip-kbd");

    // 1. Open tooltip and move pointer from trigger onto the tooltip across the 8px gap.
    await trigger.hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });
    await expect(label).toHaveText(
      "/Users/timo/sessions-v1/abc/scratch/report.md",
    );
    await expect(kbd).toHaveText("⌘K");

    const kbdUserSelect = await kbd.evaluate((el) => {
      const cs = getComputedStyle(el);
      return cs.userSelect || cs.webkitUserSelect;
    });
    expect(kbdUserSelect).toBe("none");

    const tipBox = (await tooltip.boundingBox())!;
    await p.mouse.move(
      tipBox.x + tipBox.width / 2,
      tipBox.y + tipBox.height / 2,
    );

    // Wait longer than the 150ms hover-bridge close timer: tooltip must stay open.
    await p.waitForTimeout(260);
    await expect(tooltip).toBeVisible();

    // 2. Drag-select text inside .pt-tooltip-label: tooltip stays open and selection matches.
    const labelBox = (await label.boundingBox())!;
    await p.mouse.move(labelBox.x + 2, labelBox.y + labelBox.height / 2);
    await p.mouse.down();
    await p.mouse.move(
      labelBox.x + labelBox.width - 2,
      labelBox.y + labelBox.height / 2,
      { steps: 6 },
    );
    await p.mouse.up();

    await expect(tooltip).toBeVisible();
    const selectedText = await p.evaluate(
      () => window.getSelection()?.toString() ?? "",
    );
    expect(selectedText.length).toBeGreaterThan(10);
    expect("/Users/timo/sessions-v1/abc/scratch/report.md").toContain(
      selectedText,
    );

    // Moving the pointer away while a non-collapsed selection exists inside the tooltip keeps it open.
    await p.mouse.move(100, 100);
    await p.waitForTimeout(260);
    await expect(tooltip).toBeVisible();

    // Pressing Escape dismisses immediately even with an active selection.
    await p.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);

    // 3. Re-open, hover into tooltip without selecting, then leave -> dismisses after hover-bridge delay.
    await p.evaluate(() => window.getSelection()?.removeAllRanges());
    await trigger.hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });
    const tipBox2 = (await tooltip.boundingBox())!;
    await p.mouse.move(
      tipBox2.x + tipBox2.width / 2,
      tipBox2.y + tipBox2.height / 2,
    );
    await p.waitForTimeout(220);
    await expect(tooltip).toBeVisible();

    await p.mouse.move(100, 100);
    await expect(tooltip).toHaveCount(0, { timeout: 600 });

    // 4. Re-open, hover into tooltip, then click outside -> dismisses immediately.
    await trigger.hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });
    const tipBox3 = (await tooltip.boundingBox())!;
    await p.mouse.move(
      tipBox3.x + tipBox3.width / 2,
      tipBox3.y + tipBox3.height / 2,
    );
    await p.mouse.click(100, 100);
    await expect(tooltip).toHaveCount(0);

    await p.evaluate(() =>
      document.getElementById("pt-copyable-tip-trigger")?.remove(),
    );
  });

  test("suppresses hover retargeting onto an adjacent titled control while selecting or holding a tooltip selection, while retaining Escape and outside-click dismissal", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    await p.evaluate(() => {
      const wrap = document.createElement("div");
      wrap.id = "pt-adjacent-sel-wrap";
      wrap.style.position = "fixed";
      wrap.style.left = "400px";
      wrap.style.top = "260px";
      wrap.style.display = "flex";
      wrap.style.gap = "8px";
      wrap.style.zIndex = "9999";

      const btnA = document.createElement("button");
      btnA.id = "pt-adjacent-sel-a";
      btnA.textContent = "Control A";
      btnA.setAttribute(
        "title",
        "/Users/timo/sessions-v1/alpha/report.md (⌘A)",
      );

      const btnB = document.createElement("button");
      btnB.id = "pt-adjacent-sel-b";
      btnB.textContent = "Control B";
      btnB.setAttribute(
        "title",
        "/Users/timo/sessions-v1/beta/other.md (⌘B)",
      );

      wrap.append(btnA, btnB);
      document.body.appendChild(wrap);
    });

    const btnA = p.locator("#pt-adjacent-sel-a");
    const btnB = p.locator("#pt-adjacent-sel-b");
    const tooltip = p.locator("[data-pt-tooltip]");
    const label = tooltip.locator(".pt-tooltip-label");

    const boxB = (await btnB.boundingBox())!;

    // 1. Open tooltip for Control A and drag-select from the tooltip beyond it onto Control B.
    await btnA.hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });
    await expect(label).toHaveText("/Users/timo/sessions-v1/alpha/report.md");

    const labelBox = (await label.boundingBox())!;
    await p.mouse.move(labelBox.x + 4, labelBox.y + labelBox.height / 2);
    await p.mouse.down();
    await p.mouse.move(
      labelBox.x + labelBox.width - 4,
      labelBox.y + labelBox.height / 2,
      { steps: 4 },
    );
    // Continue dragging directly onto adjacent titled Control B before releasing.
    await p.mouse.move(boxB.x + boxB.width / 2, boxB.y + boxB.height / 2, {
      steps: 4,
    });

    // While dragging over Control B, tooltip must NOT retarget to Control B.
    await expect(tooltip).toBeVisible();
    await expect(label).toHaveText("/Users/timo/sessions-v1/alpha/report.md");

    await p.mouse.up();

    // After releasing over Control B with a non-collapsed selection, tooltip and selection remain intact.
    await p.waitForTimeout(220);
    await expect(tooltip).toBeVisible();
    await expect(label).toHaveText("/Users/timo/sessions-v1/alpha/report.md");
    const selectedText = await p.evaluate(
      () => window.getSelection()?.toString() ?? "",
    );
    expect(selectedText.length).toBeGreaterThan(5);
    expect(selectedText).toContain("sessions-v1/alpha/report.md");

    // Moving across Control B again while the selection exists must still not retarget.
    await p.mouse.move(boxB.x + 6, boxB.y + boxB.height / 2);
    await p.mouse.move(boxB.x + boxB.width - 6, boxB.y + boxB.height / 2);
    await p.waitForTimeout(220);
    await expect(tooltip).toBeVisible();
    await expect(label).toHaveText("/Users/timo/sessions-v1/alpha/report.md");

    // Escape still dismisses immediately.
    await p.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);

    // 2. Re-open Control A, select text inside tooltip, move over Control B, then click outside -> dismisses immediately.
    await p.evaluate(() => window.getSelection()?.removeAllRanges());
    await btnA.hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });
    await expect(label).toHaveText("/Users/timo/sessions-v1/alpha/report.md");

    const labelBox2 = (await label.boundingBox())!;
    await p.mouse.move(labelBox2.x + 4, labelBox2.y + labelBox2.height / 2);
    await p.mouse.down();
    await p.mouse.move(
      labelBox2.x + labelBox2.width - 4,
      labelBox2.y + labelBox2.height / 2,
      { steps: 4 },
    );
    await p.mouse.up();

    await p.mouse.move(boxB.x + boxB.width / 2, boxB.y + boxB.height / 2);
    await p.waitForTimeout(220);
    await expect(tooltip).toBeVisible();
    await expect(label).toHaveText("/Users/timo/sessions-v1/alpha/report.md");

    await p.mouse.click(100, 100);
    await expect(tooltip).toHaveCount(0);

    await p.evaluate(() =>
      document.getElementById("pt-adjacent-sel-wrap")?.remove(),
    );
  });

  test("keyboard-focused trigger keeps tooltip open when drag-selecting text from it, and dismisses cleanly on Tab-away, Escape, or outside click", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    await p.evaluate(() => {
      const wrap = document.createElement("div");
      wrap.id = "pt-kbd-sel-wrap";
      wrap.style.position = "fixed";
      wrap.style.left = "420px";
      wrap.style.top = "260px";
      wrap.style.display = "flex";
      wrap.style.gap = "12px";
      wrap.style.zIndex = "9999";

      const beforeFocus = document.createElement("input");
      beforeFocus.id = "pt-kbd-sel-before";
      beforeFocus.type = "text";
      beforeFocus.setAttribute("aria-label", "Before focusable control");

      const trigger = document.createElement("button");
      trigger.id = "pt-kbd-sel-trigger";
      trigger.textContent = "Inspect path";
      trigger.setAttribute(
        "title",
        "/Users/timo/sessions-v1/kbd/report.md (⌘F)",
      );

      const nextFocus = document.createElement("input");
      nextFocus.id = "pt-kbd-sel-next";
      nextFocus.type = "text";
      nextFocus.setAttribute("aria-label", "Next focusable control");

      wrap.append(beforeFocus, trigger, nextFocus);
      document.body.appendChild(wrap);
    });

    const beforeFocus = p.locator("#pt-kbd-sel-before");
    const trigger = p.locator("#pt-kbd-sel-trigger");
    const nextFocus = p.locator("#pt-kbd-sel-next");
    const tooltip = p.locator("[data-pt-tooltip]");
    const label = tooltip.locator(".pt-tooltip-label");

    async function focusTriggerViaKeyboard() {
      await p.mouse.move(100, 100);
      await p.keyboard.press("Shift");
      await trigger.focus();
      await expect(trigger).toBeFocused();
      await expect(tooltip).toBeVisible({ timeout: 500 });
      await expect(label).toHaveText("/Users/timo/sessions-v1/kbd/report.md");
    }

    async function dragSelectTooltipLabel() {
      const labelBox = (await label.boundingBox())!;
      await p.mouse.move(labelBox.x + 2, labelBox.y + labelBox.height / 2);
      await p.mouse.down();
      // Even if mouse-down blurs the focused trigger, the tooltip must stay open.
      await expect(tooltip).toBeVisible();
      await p.mouse.move(
        labelBox.x + labelBox.width - 2,
        labelBox.y + labelBox.height / 2,
        { steps: 6 },
      );
      await p.mouse.up();
      await expect(tooltip).toBeVisible();
      const selectedText = await p.evaluate(
        () => window.getSelection()?.toString() ?? "",
      );
      expect(selectedText.length).toBeGreaterThan(10);
      expect("/Users/timo/sessions-v1/kbd/report.md").toContain(selectedText);
    }

    // 1. Keyboard focus -> normal Tab-away to next focusable element still dismisses immediately.
    await focusTriggerViaKeyboard();
    await p.keyboard.press("Tab");
    await expect(nextFocus).toBeFocused();
    await expect(tooltip).toHaveCount(0);

    // 2. Keyboard focus -> drag-select inside tooltip -> stays open -> Tab-away dismisses cleanly.
    await focusTriggerViaKeyboard();
    await dragSelectTooltipLabel();
    await p.keyboard.press("Tab");
    await expect(beforeFocus).toBeFocused();
    await expect(tooltip).toHaveCount(0);

    // 3. Keyboard focus -> drag-select inside tooltip -> Escape dismisses cleanly.
    await p.evaluate(() => window.getSelection()?.removeAllRanges());
    await focusTriggerViaKeyboard();
    await dragSelectTooltipLabel();
    await p.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);

    // 4. Keyboard focus -> drag-select inside tooltip -> outside click dismisses cleanly.
    await p.evaluate(() => window.getSelection()?.removeAllRanges());
    await focusTriggerViaKeyboard();
    await dragSelectTooltipLabel();
    await p.mouse.click(100, 100);
    await expect(tooltip).toHaveCount(0);

    await p.evaluate(() =>
      document.getElementById("pt-kbd-sel-wrap")?.remove(),
    );
  });
});

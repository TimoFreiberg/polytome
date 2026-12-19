import { expect, test } from "@playwright/test";

test.describe("FR #28, #29, #30: sidebar resizing and session hover preview", () => {
  test("left sidebar resizes down to 120px min-width, persists on pointerup across reload, and has no horizontal overflow", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    const sidebar = p.locator("aside.sidebar");
    const resizer = p.locator("[data-left-sidebar-resizer]");
    const shell = p.locator(".shell");
    await expect(resizer).toBeVisible();

    const startBox = await resizer.boundingBox();
    expect(startBox).not.toBeNull();
    const startX = startBox!.x + startBox!.width / 2;
    const startY = startBox!.y + startBox!.height / 2;

    // Drag far left (past 120px) to verify min-width clamping and deferred persistence.
    await p.mouse.move(startX, startY);
    await p.mouse.down();
    await p.mouse.move(40, startY, { steps: 6 });

    await expect(shell).toHaveAttribute("data-resizing", "true");
    const dragVar = await shell.evaluate((el) =>
      (el as HTMLElement).style.getPropertyValue("--left-sidebar-width").trim(),
    );
    expect(dragVar).toBe("120px");

    // Persistence must be deferred until pointerup.
    const storedDuringDrag = await p.evaluate(() =>
      localStorage.getItem("pt:left-sidebar-width"),
    );
    expect(storedDuringDrag).toBeNull();

    await p.mouse.up();
    await expect(shell).not.toHaveAttribute("data-resizing", "true");

    const narrowBox = await sidebar.boundingBox();
    expect(narrowBox).not.toBeNull();
    expect(Math.round(narrowBox!.width)).toBe(120);

    const storedAfterUp = await p.evaluate(() =>
      localStorage.getItem("pt:left-sidebar-width"),
    );
    expect(storedAfterUp).toBe("120");

    // Verify no horizontal overflow inside the sidebar or its footer at 120px.
    const overflow = await sidebar.evaluate((el) => {
      const footer = el.querySelector<HTMLElement>(".sidebar-footer");
      return {
        sidebarOverflow: el.scrollWidth > el.clientWidth,
        footerOverflow: footer ? footer.scrollWidth > footer.clientWidth : false,
      };
    });
    expect(overflow).toEqual({ sidebarOverflow: false, footerOverflow: false });

    // Width persists across reload.
    await p.reload();
    await expect(p.locator(".operator")).toContainText("startup");
    const reloadedBox = await p.locator("aside.sidebar").boundingBox();
    expect(reloadedBox).not.toBeNull();
    expect(Math.round(reloadedBox!.width)).toBe(120);

    // Double-click resets width back to default (~239px).
    await p.locator("[data-left-sidebar-resizer]").dblclick();
    const resetBox = await p.locator("aside.sidebar").boundingBox();
    expect(resetBox).not.toBeNull();
    expect(Math.round(resetBox!.width)).toBeGreaterThan(200);
    const clearedStorage = await p.evaluate(() =>
      localStorage.getItem("pt:left-sidebar-width"),
    );
    expect(clearedStorage).toBeNull();
  });

  test("right sidebar resizes smoothly via CSS custom property and data-resizing, persisting only on pointerup", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    // Open a pane so the right sidebar enters split layout.
    await p.locator('[data-open-pane="report"]').click();
    const workbench = p.locator("[data-workbench]");
    const resizer = p.locator("[data-workbench-resizer]");
    const rightSidebar = p.locator("[data-right-sidebar]");
    await expect(resizer).toBeVisible();
    await expect(rightSidebar).toBeVisible();

    const initialRightBox = await rightSidebar.boundingBox();
    const resizerBox = await resizer.boundingBox();
    expect(initialRightBox).not.toBeNull();
    expect(resizerBox).not.toBeNull();

    const wbKey = "pt:workbench:a";
    const beforeStorage = await p.evaluate(
      (k) => localStorage.getItem(k),
      wbKey,
    );

    const startX = resizerBox!.x + resizerBox!.width / 2;
    const startY = resizerBox!.y + resizerBox!.height / 2;
    const targetX = startX - 90;

    await p.mouse.move(startX, startY);
    await p.mouse.down();
    await p.mouse.move(targetX, startY, { steps: 6 });

    await expect(workbench).toHaveAttribute("data-resizing", "true");
    const cssWidth = await workbench.evaluate((el) =>
      (el as HTMLElement).style
        .getPropertyValue("--right-sidebar-width")
        .trim(),
    );
    expect(cssWidth).toMatch(/^\d+px$/);
    const parsedCssWidth = Number.parseInt(cssWidth, 10);
    expect(parsedCssWidth).toBeGreaterThan(initialRightBox!.width + 60);

    // localStorage must not be rewritten during pointermove.
    const duringStorage = await p.evaluate(
      (k) => localStorage.getItem(k),
      wbKey,
    );
    expect(duringStorage).toBe(beforeStorage);

    await p.mouse.up();
    await expect(workbench).not.toHaveAttribute("data-resizing", "true");

    const afterStorage = await p.evaluate(
      (k) => JSON.parse(localStorage.getItem(k) || "{}"),
      wbKey,
    );
    expect(afterStorage.split_width).toBe(parsedCssWidth);

    const finalRightBox = await rightSidebar.boundingBox();
    expect(finalRightBox).not.toBeNull();
    expect(Math.abs(finalRightBox!.width - parsedCssWidth)).toBeLessThanOrEqual(
      2,
    );

    // Persists across reload.
    await p.reload();
    await expect(p.locator("[data-right-sidebar]")).toBeVisible();
    const reloadedRightBox = await p
      .locator("[data-right-sidebar]")
      .boundingBox();
    expect(reloadedRightBox).not.toBeNull();
    expect(
      Math.abs(reloadedRightBox!.width - parsedCssWidth),
    ).toBeLessThanOrEqual(2);
  });

  test("hovering a session row displays the preview card with full title and current /fyi text and dismisses cleanly", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    const rowA = p.locator('aside.sidebar .session.row[data-session-id="a"]');
    const card = p.locator("[data-session-preview-card]");

    await rowA.hover();
    await expect(card).toBeVisible();
    await expect(card.locator("[data-session-preview-title]")).toHaveText(
      "Cold start regression",
    );
    await expect(card.locator("[data-session-preview-meta]")).toContainText(
      "atlas",
    );
    await expect(card.locator("[data-session-preview-status]")).toHaveText(
      "Live",
    );
    await expect(card.locator("[data-session-preview-fyi]")).toBeVisible();
    await expect(card.locator("[data-session-preview-fyi]")).toContainText(
      "Verified plugin manifest cache; benchmarking warm startup delta across 3 runs.",
    );

    // Card is positioned to the right of the row and stays inside the viewport.
    const rowBox = await rowA.boundingBox();
    const cardBox = await card.boundingBox();
    expect(rowBox).not.toBeNull();
    expect(cardBox).not.toBeNull();
    expect(cardBox!.x).toBeGreaterThanOrEqual(rowBox!.x + rowBox!.width);
    expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(1340);
    expect(cardBox!.y + cardBox!.height).toBeLessThanOrEqual(870);

    // Dismisses on mouseleave.
    await p.locator(".workbench-main").hover();
    await expect(card).toHaveCount(0);

    // Hover a session without /fyi text: card shows title/status and omits FYI block.
    const rowD = p.locator('aside.sidebar .session.row[data-session-id="d"]');
    await rowD.hover();
    await expect(card).toBeVisible();
    await expect(card.locator("[data-session-preview-title]")).toHaveText(
      "Preview server",
    );
    await expect(card.locator("[data-session-preview-status]")).toHaveText(
      "Working",
    );
    await expect(card.locator("[data-session-preview-fyi]")).toHaveCount(0);

    // Dismisses on Escape.
    await p.keyboard.press("Escape");
    await expect(card).toHaveCount(0);

    // Hover again and dismiss on window resize.
    await rowA.hover();
    await expect(card).toBeVisible();
    await p.setViewportSize({ width: 1200, height: 870 });
    await expect(card).toHaveCount(0);
  });

  test("switching A -> B does not show stale cached FYI after sessions_updated replaces or clears A's latest_fyi", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    const sessionA = {
      session_key: "local:a",
      session_id: "a",
      host_id: "local",
      title: "Session Alpha",
      project_name: "atlas",
      activity: {},
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
      warm_cache: { state: "unknown_or_cold" },
      lifecycle: "live",
      latest_fyi: "Initial summary FYI on A",
    };
    const sessionB = {
      session_key: "local:b",
      session_id: "b",
      host_id: "local",
      title: "Session Beta",
      project_name: "atlas",
      activity: {},
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
      warm_cache: { state: "unknown_or_cold" },
      lifecycle: "live",
    };
    const baseView = {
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
    };
    let emit = (_event: unknown) => {};
    await p.routeWebSocket("**/api/bridge*", (ws) => {
      emit = (event) => ws.send(JSON.stringify({ event }));
      ws.onMessage((m) => {
        const { req, id } = JSON.parse(String(m));
        let data: unknown = { applied: true };
        if (req.type === "get_bootstrap") {
          data = {
            sessions: [sessionA, sessionB],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            dev_ui_feedback_enabled: true,
          };
        } else if (req.type === "subscribe_session") {
          data = {
            ...baseView,
            session_key: req.session_key,
            fyi_updates:
              req.session_key === "local:a"
                ? ["Initial summary FYI on A", "Cached live FYI on A"]
                : [],
          };
        }
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      });
    });

    await p.setViewportSize({ width: 1340, height: 870 });
    await p.goto("/?pt_token=test");

    const rowA = p.locator('aside.sidebar .session.row[data-session-id="local:a"]');
    const rowB = p.locator('aside.sidebar .session.row[data-session-id="local:b"]');
    const card = p.locator("[data-session-preview-card]");
    await expect(rowA).toBeVisible();
    await expect(rowB).toBeVisible();

    // While A is subscribed, hover preview reflects its live fyi_updates.
    await rowA.hover();
    await expect(card.locator("[data-session-preview-fyi]")).toContainText(
      "Cached live FYI on A",
    );

    // Switch A -> B so A is unsubscribed while views["local:a"] remains cached.
    await rowB.click();
    await expect(rowB).toHaveClass(/chosen/);
    await p.locator(".workbench-main").hover();
    await expect(card).toHaveCount(0);

    // Background sessions_updated replaces A's latest_fyi.
    emit({
      type: "sessions_updated",
      sessions: [
        { ...sessionA, latest_fyi: "Updated background FYI on A" },
        sessionB,
      ],
      archived_recent: [],
    });

    await rowA.hover();
    await expect(card.locator("[data-session-preview-fyi]")).toContainText(
      "Updated background FYI on A",
    );

    // Background sessions_updated clears A's latest_fyi.
    await p.locator(".workbench-main").hover();
    await expect(card).toHaveCount(0);
    const { latest_fyi: _omitted, ...sessionACleared } = sessionA;
    emit({
      type: "sessions_updated",
      sessions: [sessionACleared, sessionB],
      archived_recent: [],
    });

    await rowA.hover();
    await expect(card).toBeVisible();
    await expect(card.locator("[data-session-preview-fyi]")).toHaveCount(0);
  });

  test("left sidebar width clamps on window resize without overwriting stored preference, and blur ends resize drag", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    const resizer = p.locator("[data-left-sidebar-resizer]");
    const shell = p.locator(".shell");
    const box = await resizer.boundingBox();
    expect(box).not.toBeNull();
    const startX = box!.x + box!.width / 2;
    const startY = box!.y + box!.height / 2;

    // Drag to 400px, then simulate window blur mid-drag to verify clean termination.
    await p.mouse.move(startX, startY);
    await p.mouse.down();
    await p.mouse.move(400, startY, { steps: 6 });
    await expect(shell).toHaveAttribute("data-resizing", "true");
    await p.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(shell).not.toHaveAttribute("data-resizing", "true");
    await p.mouse.up();

    const stored = await p.evaluate(() =>
      localStorage.getItem("pt:left-sidebar-width"),
    );
    expect(Number(stored)).toBeGreaterThanOrEqual(380);

    // Shrink viewport: effective width must clamp while stored preference stays intact.
    await p.setViewportSize({ width: 700, height: 870 });
    await expect
      .poll(async () =>
        Number.parseInt(
          await shell.evaluate((el) =>
            (el as HTMLElement).style
              .getPropertyValue("--left-sidebar-width")
              .trim(),
          ),
          10,
        ),
      )
      .toBeLessThanOrEqual(315);
    const storedAfterShrink = await p.evaluate(() =>
      localStorage.getItem("pt:left-sidebar-width"),
    );
    expect(storedAfterShrink).toBe(stored);

    // Widen viewport back: stored preference is restored.
    await p.setViewportSize({ width: 1340, height: 870 });
    await expect
      .poll(async () =>
        shell.evaluate((el) =>
          (el as HTMLElement).style
            .getPropertyValue("--left-sidebar-width")
            .trim(),
        ),
      )
      .toBe(`${stored}px`);
  });
});

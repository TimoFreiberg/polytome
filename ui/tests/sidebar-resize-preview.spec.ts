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
    await p.locator("[data-toggle-drawer]").click();
    await p.locator('[data-rs-action="review"]').click();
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
    // Width updates are coalesced into animation frames during a drag.
    const readWidth = () => workbench.evaluate((el) =>
      (el as HTMLElement).style
        .getPropertyValue("--right-sidebar-width")
        .trim(),
    );
    await expect.poll(async () => Number.parseInt(await readWidth(), 10))
      .toBeGreaterThan(initialRightBox!.width + 60);
    const cssWidth = await readWidth();
    expect(cssWidth).toMatch(/^\d+px$/);
    const parsedCssWidth = Number.parseInt(cssWidth, 10);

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
    await expect(card.locator("[data-session-preview-status]")).toHaveCount(0);
    await expect(card.locator("[data-session-preview-fyi]")).toBeVisible();
    await expect(card.locator("[data-session-preview-fyi]")).toContainText(
      "Verified plugin manifest cache; benchmarking warm startup delta across 3 runs.",
    );

    const fits = await card.locator("[data-session-preview-title]").evaluate((title) => {
      title.textContent = "long-unbroken-session-name".repeat(5);
      const head = title.parentElement!;
      return head.scrollWidth <= head.clientWidth;
    });
    expect(fits).toBe(true);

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

    // Hover again and verify window resize keeps the preview repositioned within viewport.
    await rowA.hover();
    await expect(card).toBeVisible();
    await p.setViewportSize({ width: 1200, height: 600 });
    await expect(card).toBeVisible();
    const resizedBox = await card.boundingBox();
    expect(resizedBox).not.toBeNull();
    expect(resizedBox!.x).toBeGreaterThanOrEqual(0);
    expect(resizedBox!.y).toBeGreaterThanOrEqual(0);
    expect(resizedBox!.x + resizedBox!.width).toBeLessThanOrEqual(1200);
    expect(resizedBox!.y + resizedBox!.height).toBeLessThanOrEqual(600);
    await p.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
  });

  test("sidebar status distinguishes active turns, background jobs, and omits Live/Stopped badges on settled sessions", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    const sessions = [
      {
        session_key: "local:turn",
        session_id: "turn",
        host_id: "local",
        title: "Active turn session",
        project_name: "atlas",
        activity: {
          turn_in_flight: true,
          active_job_count: 0,
          active_service_count: 0,
        },
        archive_risk: {
          requires_double_confirm: true,
          at_risk_items: ["active turn"],
        },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "live",
      },
      {
        session_key: "local:job",
        session_id: "job",
        host_id: "local",
        title: "Background job session",
        project_name: "atlas",
        activity: {
          turn_in_flight: false,
          active_job_count: 1,
          active_service_count: 0,
        },
        archive_risk: {
          requires_double_confirm: true,
          at_risk_items: ["1 running job"],
        },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "live",
      },
      {
        session_key: "local:idle-live",
        session_id: "idle-live",
        host_id: "local",
        title: "Settled live session",
        project_name: "atlas",
        activity: {
          turn_in_flight: false,
          active_job_count: 0,
          active_service_count: 0,
        },
        archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "live",
      },
      {
        session_key: "local:idle-stopped",
        session_id: "idle-stopped",
        host_id: "local",
        title: "Settled stopped session",
        project_name: "atlas",
        activity: {
          turn_in_flight: false,
          active_job_count: 0,
          active_service_count: 0,
        },
        archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "stopped",
      },
    ];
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
          data = { ...baseView, session_key: req.session_key };
        }
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      });
    });

    await p.setViewportSize({ width: 1340, height: 870 });
    await p.goto("/?pt_token=test");

    const rowTurn = p.locator('aside.sidebar .session.row[data-session-id="local:turn"]');
    const rowJob = p.locator('aside.sidebar .session.row[data-session-id="local:job"]');
    const rowIdleLive = p.locator('aside.sidebar .session.row[data-session-id="local:idle-live"]');
    const rowIdleStopped = p.locator('aside.sidebar .session.row[data-session-id="local:idle-stopped"]');
    const card = p.locator("[data-session-preview-card]");

    // Active turn: spinner only.
    await expect(rowTurn.locator(".state svg.spin")).toHaveCount(1);
    await expect(rowTurn.locator("[data-jobs-indicator]")).toHaveCount(0);
    await rowTurn.hover();
    await expect(card.locator("[data-session-preview-status]")).toHaveText("Working");

    // Job-only: subtle 3-dot indicator, no spinner.
    await expect(rowJob.locator(".state svg.spin")).toHaveCount(0);
    await expect(rowJob.locator("[data-jobs-indicator]")).toHaveCount(1);
    await expect(rowJob.locator("[data-jobs-indicator] span")).toHaveCount(3);
    await rowJob.hover();
    await expect(card.locator("[data-session-preview-status]")).toHaveText("Background job");

    // Settled & read live session: no icon in .state, no Live badge in hover preview.
    await expect(rowIdleLive.locator(".state > *")).toHaveCount(0);
    await rowIdleLive.hover();
    await expect(card).toBeVisible();
    await expect(card.locator("[data-session-preview-status]")).toHaveCount(0);

    // Settled & read stopped session: no icon in .state, no Stopped badge in hover preview.
    await expect(rowIdleStopped.locator(".state > *")).toHaveCount(0);
    await rowIdleStopped.hover();
    await expect(card).toBeVisible();
    await expect(card.locator("[data-session-preview-status]")).toHaveCount(0);

    // Running filter includes both active turn and background job sessions, excluding idle ones.
    await p.keyboard.press("Escape");
    await p.locator("[data-sidebar-filter-trigger]").click();
    await p.locator('[data-filter-option="running"]').click();
    await expect(rowTurn).toBeVisible();
    await expect(rowJob).toBeVisible();
    await expect(rowIdleLive).toHaveCount(0);
    await expect(rowIdleStopped).toHaveCount(0);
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

  test("wide saved left sidebar clamps for split at 920px, below split breakpoint, and restores on expansion without overwriting storage", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    // Pre-seed a wide saved sidebar preference (420px) before loading.
    await p.addInitScript(() => {
      localStorage.setItem("pt:left-sidebar-width", "420");
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    const shell = p.locator(".shell");
    const sidebar = p.locator("aside.sidebar");
    const workbench = p.locator("[data-workbench]");
    const mainPane = p.locator(".workbench-main");
    const rightSidebar = p.locator("[data-right-sidebar]");

    const cssLeftWidth = () =>
      shell.evaluate((el) =>
        Number.parseInt(
          (el as HTMLElement).style
            .getPropertyValue("--left-sidebar-width")
            .trim(),
          10,
        ),
      );
    const storedWidth = () =>
      p.evaluate(() => localStorage.getItem("pt:left-sidebar-width"));

    // At 1340px with split closed, rendered width matches saved 420px.
    await expect.poll(cssLeftWidth).toBe(420);
    expect(await storedWidth()).toBe("420");

    // Open a pane so the workbench enters split layout at 1340px (still fits 420px).
    await p.locator("[data-toggle-drawer]").click();
    await p.locator('[data-rs-action="review"]').click();
    await expect(workbench).toHaveAttribute("data-workbench-layout", "split");
    await expect(rightSidebar).toBeVisible();
    await expect.poll(cssLeftWidth).toBe(420);

    // Shrink to 920px (still above 900px split breakpoint -> split remains open).
    // Must reserve 280px main + 240px right + dividers -> left sidebar clamps to <= 400px.
    await p.setViewportSize({ width: 920, height: 870 });
    await expect(workbench).toHaveAttribute("data-workbench-layout", "split");
    await expect.poll(cssLeftWidth).toBeLessThanOrEqual(400);
    const at920 = await p.evaluate(() => {
      const sb = document.querySelector("aside.sidebar")!.getBoundingClientRect();
      const mn = document.querySelector(".workbench-main")!.getBoundingClientRect();
      const rs = document.querySelector("[data-right-sidebar]")!.getBoundingClientRect();
      const wb = document.querySelector("[data-workbench]")!;
      return {
        sidebarW: Math.round(sb.width),
        mainW: Math.round(mn.width),
        rightW: Math.round(rs.width),
        wbOverflow: wb.scrollWidth > wb.clientWidth + 1,
      };
    });
    expect(at920.sidebarW).toBeLessThanOrEqual(400);
    expect(at920.mainW).toBeGreaterThanOrEqual(280);
    expect(at920.rightW).toBeGreaterThanOrEqual(240);
    expect(at920.wbOverflow).toBe(false);
    // Stored preference must remain untouched!
    expect(await storedWidth()).toBe("420");

    // Closing split at 920px relaxes the clamp (floor(920*0.45)=414) without touching storage;
    // reopening split immediately re-clamps to <= 400px.
    await p.locator("[data-toggle-drawer]").click();
    await expect(workbench).toHaveAttribute("data-workbench-layout", "hidden");
    await expect.poll(cssLeftWidth).toBe(414);
    expect(await storedWidth()).toBe("420");
    await p.locator("[data-toggle-drawer]").click();
    await expect(workbench).toHaveAttribute("data-workbench-layout", "split");
    await expect.poll(cssLeftWidth).toBeLessThanOrEqual(400);
    expect(await storedWidth()).toBe("420");

    // Shrink below the 900px split breakpoint (860px -> workbench switches to "full").
    // Rendered width clamps to floor(860 * 0.45) = 387px; stored preference stays "420".
    await p.setViewportSize({ width: 860, height: 870 });
    await expect(workbench).toHaveAttribute("data-workbench-layout", "full");
    await expect.poll(cssLeftWidth).toBe(387);
    expect(await storedWidth()).toBe("420");

    // Expand back to 1340px -> split returns and rendered width restores to saved 420px!
    await p.setViewportSize({ width: 1340, height: 870 });
    await expect(workbench).toHaveAttribute("data-workbench-layout", "split");
    await expect.poll(cssLeftWidth).toBe(420);
    const restoredBox = await sidebar.boundingBox();
    expect(Math.round(restoredBox!.width)).toBe(420);
    expect(await storedWidth()).toBe("420");

    // Stationary click on the divider at 920px (while clamped to <=400px) must NOT
    // overwrite the stored 420px preference; expanding back to 1340px must restore 420px.
    await p.setViewportSize({ width: 920, height: 870 });
    await expect(workbench).toHaveAttribute("data-workbench-layout", "split");
    await expect.poll(cssLeftWidth).toBeLessThanOrEqual(400);
    const resizer = p.locator("[data-left-sidebar-resizer]");
    const clickBox = await resizer.boundingBox();
    expect(clickBox).not.toBeNull();
    const clickX = clickBox!.x + clickBox!.width / 2;
    const clickY = clickBox!.y + clickBox!.height / 2;
    await p.mouse.move(clickX, clickY);
    await p.mouse.down();
    await p.mouse.up();
    expect(await storedWidth()).toBe("420");
    await p.setViewportSize({ width: 1340, height: 870 });
    await expect(workbench).toHaveAttribute("data-workbench-layout", "split");
    await expect.poll(cssLeftWidth).toBe(420);
    const restoredAfterClick = await sidebar.boundingBox();
    expect(Math.round(restoredAfterClick!.width)).toBe(420);
    expect(await storedWidth()).toBe("420");

    // Verify dragging the left resizer rightward at 920px with split open uses the same clamp.
    await p.setViewportSize({ width: 920, height: 870 });
    await expect(workbench).toHaveAttribute("data-workbench-layout", "split");
    const rBox = await resizer.boundingBox();
    expect(rBox).not.toBeNull();
    await p.mouse.move(rBox!.x + rBox!.width / 2, rBox!.y + rBox!.height / 2);
    await p.mouse.down();
    await p.mouse.move(650, rBox!.y + rBox!.height / 2, { steps: 6 });
    const draggedWidth = await cssLeftWidth();
    expect(draggedWidth).toBeLessThanOrEqual(400);
    await p.mouse.up();
    const afterDragMain = await mainPane.boundingBox();
    const afterDragRight = await rightSidebar.boundingBox();
    expect(Math.round(afterDragMain!.width)).toBeGreaterThanOrEqual(280);
    expect(Math.round(afterDragRight!.width)).toBeGreaterThanOrEqual(240);
  });

  test("growing a bottom-row preview via live /fyi keeps all edges inside the viewport and scrolls tall content", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    const sessions = Array.from({ length: 9 }, (_, i) => ({
      session_key: `local:s${i + 1}`,
      session_id: `s${i + 1}`,
      host_id: "local",
      title: `Session ${i + 1}`,
      project_name: "atlas",
      activity: {},
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
      warm_cache: { state: "unknown_or_cold" },
      lifecycle: "live",
      latest_fyi: i === 8 ? "Line 1: initial short FYI" : `Brief note ${i + 1}`,
    }));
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
            sessions,
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          };
        } else if (req.type === "subscribe_session") {
          data = {
            ...baseView,
            session_key: req.session_key,
            fyi_updates: [],
          };
        }
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      });
    });

    await p.setViewportSize({ width: 1100, height: 500 });
    await p.goto("/?pt_token=test");

    const bottomRow = p.locator(
      'aside.sidebar .session.row[data-session-id="local:s9"]',
    );
    const firstRow = p.locator(
      'aside.sidebar .session.row[data-session-id="local:s1"]',
    );
    const card = p.locator("[data-session-preview-card]");
    await expect(bottomRow).toBeVisible();
    await bottomRow.scrollIntoViewIfNeeded();

    // Open preview on the bottom-most row.
    await bottomRow.hover();
    await expect(card).toBeVisible();
    await expect(card.locator("[data-session-preview-fyi]")).toContainText(
      "Line 1: initial short FYI",
    );

    const cardMetrics = () =>
      card.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return {
          top: r.top,
          bottom: r.bottom,
          left: r.left,
          right: r.right,
          height: r.height,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          overflowY: style.overflowY,
          vw: window.innerWidth,
          vh: window.innerHeight,
        };
      });

    const initial = await cardMetrics();
    expect(initial.top).toBeGreaterThanOrEqual(0);
    expect(initial.bottom).toBeLessThanOrEqual(initial.vh);
    expect(initial.left).toBeGreaterThanOrEqual(0);
    expect(initial.right).toBeLessThanOrEqual(initial.vw);

    // Grow the preview moderately via live /fyi while open -> ResizeObserver repositions upward.
    const mediumFyi = Array.from(
      { length: 8 },
      (_, i) => `Line ${i + 1}: live progress update from worker`,
    ).join("\n");
    emit({
      type: "sessions_updated",
      sessions: sessions.map((s) =>
        s.session_key === "local:s9" ? { ...s, latest_fyi: mediumFyi } : s,
      ),
      archived_recent: [],
    });
    await expect(card.locator("[data-session-preview-fyi]")).toContainText(
      "Line 8: live progress update from worker",
    );
    await expect
      .poll(async () => {
        const m = await cardMetrics();
        return (
          m.top >= 0 &&
          m.bottom <= m.vh &&
          m.left >= 0 &&
          m.right <= m.vw &&
          m.top < initial.top
        );
      })
      .toBe(true);

    // Grow the preview to very tall content (40 lines) -> capped within viewport & scrollable!
    const tallFyi = Array.from(
      { length: 40 },
      (_, i) => `Line ${i + 1}: detailed live /fyi telemetry line`,
    ).join("\n");
    emit({
      type: "sessions_updated",
      sessions: sessions.map((s) =>
        s.session_key === "local:s9" ? { ...s, latest_fyi: tallFyi } : s,
      ),
      archived_recent: [],
    });
    await expect(card.locator("[data-session-preview-fyi]")).toContainText(
      "Line 40: detailed live /fyi telemetry line",
    );
    await expect
      .poll(async () => {
        const m = await cardMetrics();
        return (
          m.top >= 0 &&
          m.bottom <= m.vh &&
          m.left >= 0 &&
          m.right <= m.vw &&
          m.overflowY === "auto" &&
          m.scrollHeight > m.clientHeight
        );
      })
      .toBe(true);

    // Move pointer gradually from the bottom row across the 10px gap into the tall
    // preview card and wheel-scroll it — card must stay open and scroll cleanly!
    const rowBox = await bottomRow.boundingBox();
    const cardBox = await card.boundingBox();
    expect(rowBox).not.toBeNull();
    expect(cardBox).not.toBeNull();
    const targetCardX = cardBox!.x + Math.min(40, cardBox!.width / 2);
    const targetCardY = Math.max(
      cardBox!.y + 20,
      Math.min(rowBox!.y + rowBox!.height / 2, cardBox!.y + cardBox!.height - 20),
    );
    await p.mouse.move(targetCardX, targetCardY, { steps: 10 });
    await expect(card).toBeVisible();
    await p.mouse.wheel(0, 240);
    await expect
      .poll(async () => card.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0);
    await expect(card).toBeVisible();
    // Continue wheel-scrolling until the bottom of the tall content is reached.
    for (let i = 0; i < 8; i++) {
      await p.mouse.wheel(0, 320);
      const atBottom = await card.evaluate(
        (el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 2,
      );
      if (atBottom) break;
    }
    const scrolled = await card.evaluate((el) => ({
      scrollTop: el.scrollTop,
      atBottom: el.scrollTop + el.clientHeight >= el.scrollHeight - 2,
    }));
    expect(scrolled.scrollTop).toBeGreaterThan(0);
    expect(scrolled.atBottom).toBe(true);

    // Switching to another row and dismissing disconnects cleanly without errors.
    await firstRow.scrollIntoViewIfNeeded();
    await firstRow.hover();
    await expect(card).toHaveAttribute("data-session-preview-id", "local:s1");
    await p.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
  });

  test("left sidebar resizer supports keyboard ArrowLeft/ArrowRight resizing", async ({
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
    await expect(resizer).toBeVisible();
    await expect(resizer).toHaveAttribute("tabindex", "0");

    const initialWidth = Math.round((await sidebar.boundingBox())!.width);
    await resizer.focus();
    await expect(resizer).toBeFocused();

    await p.keyboard.press("ArrowRight");
    const widerWidth = Math.round((await sidebar.boundingBox())!.width);
    expect(widerWidth).toBeGreaterThan(initialWidth);

    await p.keyboard.press("ArrowLeft");
    await p.keyboard.press("ArrowLeft");
    const narrowerWidth = Math.round((await sidebar.boundingBox())!.width);
    expect(narrowerWidth).toBeLessThan(widerWidth);
  });
});

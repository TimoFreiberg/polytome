import { expect, test, type Page } from "@playwright/test";

async function setupMockBridge(
  p: Page,
  sessions: Array<Record<string, unknown>>,
) {
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const parsed = JSON.parse(String(m));
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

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
          content: `# ${req.rel_path ?? "README.md"}\n`,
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
}

async function openFileTab(
  p: Page,
  sessionKey: string,
  relPath: string,
  pin = true,
) {
  await p.evaluate(
    ({ sessionKey, relPath, pin }) => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { session_key: sessionKey, rel_path: relPath, pin },
        }),
      );
    },
    { sessionKey, relPath, pin },
  );
}

test.describe("Round-2 workbench polish: floating composer, split resizer, and right-sidebar tabs", () => {
  test("floating composer pill is centered at bottom (20px), shows waiting-input badge, and dismisses on Esc and outside click", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await setupMockBridge(p, [
      {
        session_key: "local:wait",
        session_id: "wait",
        host_id: "local",
        title: "Waiting session",
        project_name: "atlas",
        project_path: "/tmp/atlas",
        activity: {
          waiting_interrogative: {
            id: "int-1",
            kind: "ask_user_question",
            summary: "Pick a deployment target",
          },
        },
        archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "live",
      },
    ]);

    await p.goto("/?pt_token=test");
    await expect(
      p.locator(".session", { hasText: "Waiting session" }),
    ).toBeVisible();

    // Open a file tab and switch right sidebar to full layout.
    await openFileTab(p, "local:wait", "README.md", true);
    const workbench = p.locator("[data-workbench]");
    await p.locator("[data-right-sidebar-zoom]").click();
    await expect(workbench).toHaveAttribute("data-workbench-layout", "full");

    // Collapsed pill is centered horizontally inside workbench with ~20px bottom offset.
    const pill = p.locator("[data-floating-composer-toggle]");
    await expect(pill).toBeVisible();
    await expect(pill).toHaveAttribute("data-waiting", "true");
    await expect(pill.locator("[data-floating-waiting-badge]")).toBeVisible();

    const wbBox = await workbench.boundingBox();
    const pillBox = await pill.boundingBox();
    expect(wbBox).not.toBeNull();
    expect(pillBox).not.toBeNull();
    const wbCenterX = wbBox!.x + wbBox!.width / 2;
    const pillCenterX = pillBox!.x + pillBox!.width / 2;
    expect(Math.abs(pillCenterX - wbCenterX)).toBeLessThanOrEqual(2);
    const bottomGap = wbBox!.y + wbBox!.height - (pillBox!.y + pillBox!.height);
    expect(Math.abs(bottomGap - 20)).toBeLessThanOrEqual(2);

    // Click pill to open floating composer; waiting badge is visible in header.
    await pill.click();
    const floating = p.locator('[data-floating-composer="true"]');
    await expect(floating).toBeVisible();
    await expect(
      floating.locator(".floating-head [data-floating-waiting-badge]"),
    ).toBeVisible();

    // Escape dismisses floating composer while keeping full layout.
    await p.keyboard.press("Escape");
    await expect(floating).toHaveCount(0);
    await expect(workbench).toHaveAttribute("data-workbench-layout", "full");
    await expect(pill).toBeVisible();

    // Reopen and dismiss via outside click on the right sidebar body.
    await pill.click();
    await expect(floating).toBeVisible();
    const rsBody = p.locator("[data-right-sidebar] .rs-body");
    const rsBox = await rsBody.boundingBox();
    expect(rsBox).not.toBeNull();
    await p.mouse.click(rsBox!.x + 24, rsBox!.y + 24);
    await expect(floating).toHaveCount(0);
    await expect(pill).toBeVisible();
  });

  test("split resizer uses 10px hit target, supports ArrowLeft/ArrowRight keyboard resize, and shows active-pane focus indicator", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    // Open review pane to enter split layout.
    await p.locator("[data-toggle-drawer]").click();
    await p.locator('[data-rs-action="review"]').click();
    const workbench = p.locator("[data-workbench]");
    const resizer = p.locator("[data-workbench-resizer]");
    const rightSidebar = p.locator("[data-right-sidebar]");
    await expect(workbench).toHaveAttribute("data-workbench-layout", "split");
    await expect(resizer).toBeVisible();

    // Verify 10px hit target and tabIndex=0.
    await expect(resizer).toHaveAttribute("tabindex", "0");
    const resizerBox = await resizer.boundingBox();
    expect(resizerBox).not.toBeNull();
    expect(Math.round(resizerBox!.width)).toBe(10);

    const startWidth = (await rightSidebar.boundingBox())!.width;

    // Focus resizer and press ArrowLeft twice (expands right sidebar).
    await resizer.focus();
    await expect(resizer).toBeFocused();
    await p.keyboard.press("ArrowLeft");
    await p.keyboard.press("ArrowLeft");
    const widerWidth = (await rightSidebar.boundingBox())!.width;
    expect(widerWidth).toBeGreaterThanOrEqual(startWidth + 36);

    // Press ArrowRight once (shrinks right sidebar by 20px).
    await p.keyboard.press("ArrowRight");
    const narrowerWidth = (await rightSidebar.boundingBox())!.width;
    expect(narrowerWidth).toBeLessThan(widerWidth - 15);

    // Persisted split_width matches updated width.
    const stored = await p.evaluate(() =>
      JSON.parse(localStorage.getItem("pt:workbench:a") || "{}"),
    );
    expect(Math.abs(stored.split_width - narrowerWidth)).toBeLessThanOrEqual(2);

    // Focus-within active-pane indicator switches between main chat and right sidebar.
    await p.locator("[data-composer]").click();
    await expect
      .poll(() =>
        p.evaluate(
          () =>
            getComputedStyle(
              document.querySelector(".workbench-main")!,
              "::before",
            ).backgroundColor,
        ),
      )
      .not.toBe("rgba(0, 0, 0, 0)");
    await expect
      .poll(() =>
        p.evaluate(
          () =>
            getComputedStyle(
              document.querySelector("[data-right-sidebar]")!,
              "::before",
            ).backgroundColor,
        ),
      )
      .toBe("rgba(0, 0, 0, 0)");

    await rightSidebar.locator(".rs-tab-btn").first().focus();
    await expect
      .poll(() =>
        p.evaluate(
          () =>
            getComputedStyle(
              document.querySelector("[data-right-sidebar]")!,
              "::before",
            ).backgroundColor,
        ),
      )
      .not.toBe("rgba(0, 0, 0, 0)");
  });

  test("right-sidebar tabs support middle-click close, drag-to-reorder, and context menu actions", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await setupMockBridge(p, [
      {
        session_key: "local:tabs",
        session_id: "tabs",
        host_id: "local",
        title: "Tabs session",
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
      p.locator(".session", { hasText: "Tabs session" }),
    ).toBeVisible();

    // Open 3 pinned tabs + 1 preview tab.
    await openFileTab(p, "local:tabs", "a.ts", true);
    await openFileTab(p, "local:tabs", "b.ts", true);
    await openFileTab(p, "local:tabs", "c.ts", true);
    await openFileTab(p, "local:tabs", "preview.ts", false);

    const sidebar = p.locator("[data-right-sidebar]");
    const tabOrder = () =>
      sidebar
        .locator("[data-tab-id]")
        .evaluateAll((els) => els.map((el) => el.getAttribute("data-tab-id")));

    await expect.poll(tabOrder).toEqual([
      "fs:a.ts",
      "fs:b.ts",
      "fs:c.ts",
      "fs:preview.ts",
    ]);

    // Context menu on preview tab shows "Keep Open"; clicking it pins the tab.
    const previewTab = sidebar.locator('[data-tab-id="fs:preview.ts"]');
    await expect(previewTab).toHaveAttribute("data-preview", "true");
    await previewTab.click({ button: "right" });
    const ctxMenu = p.locator("[data-rs-tab-context-menu]");
    await expect(ctxMenu).toBeVisible();
    await expect(ctxMenu.locator("[data-rs-tab-menu-keep-open]")).toBeVisible();
    await expect(ctxMenu.locator("[data-rs-tab-menu-close-right]")).toBeDisabled();
    await ctxMenu.locator("[data-rs-tab-menu-keep-open]").click();
    await expect(ctxMenu).toHaveCount(0);
    await expect(previewTab).not.toHaveAttribute("data-preview", "true");

    // Drag first tab (a.ts) past c.ts to reorder it.
    const tabA = sidebar.locator('[data-tab-id="fs:a.ts"]');
    const tabC = sidebar.locator('[data-tab-id="fs:c.ts"]');
    const boxA = (await tabA.boundingBox())!;
    const boxC = (await tabC.boundingBox())!;
    await p.mouse.move(boxA.x + boxA.width / 2, boxA.y + boxA.height / 2);
    await p.mouse.down();
    await p.mouse.move(boxC.x + boxC.width - 4, boxC.y + boxC.height / 2, {
      steps: 8,
    });
    await p.mouse.up();

    await expect.poll(tabOrder).toEqual([
      "fs:b.ts",
      "fs:c.ts",
      "fs:a.ts",
      "fs:preview.ts",
    ]);

    // Middle-click (auxclick button=1) closes fs:c.ts.
    const tabCAfter = sidebar.locator('[data-tab-id="fs:c.ts"]');
    await tabCAfter.click({ button: "middle" });
    await expect.poll(tabOrder).toEqual([
      "fs:b.ts",
      "fs:a.ts",
      "fs:preview.ts",
    ]);

    // Context menu "Close Tabs to the Right" on fs:a.ts closes fs:preview.ts.
    await sidebar.locator('[data-tab-id="fs:a.ts"]').click({ button: "right" });
    await expect(ctxMenu).toBeVisible();
    await expect(ctxMenu.locator("[data-rs-tab-menu-keep-open]")).toHaveCount(0);
    await ctxMenu.locator("[data-rs-tab-menu-close-right]").click();
    await expect.poll(tabOrder).toEqual(["fs:b.ts", "fs:a.ts"]);

    // Context menu "Close Other Tabs" on fs:a.ts closes fs:b.ts.
    await sidebar.locator('[data-tab-id="fs:a.ts"]').click({ button: "right" });
    await expect(ctxMenu).toBeVisible();
    await ctxMenu.locator("[data-rs-tab-menu-close-others]").click();
    await expect.poll(tabOrder).toEqual(["fs:a.ts"]);

    // Context menu "Close" closes the last remaining tab and hides the sidebar.
    await sidebar.locator('[data-tab-id="fs:a.ts"]').click({ button: "right" });
    await expect(ctxMenu).toBeVisible();
    await expect(ctxMenu.locator("[data-rs-tab-menu-close-others]")).toBeDisabled();
    await ctxMenu.locator("[data-rs-tab-menu-close]").click();
    await expect(sidebar).toHaveCount(0);
  });
});

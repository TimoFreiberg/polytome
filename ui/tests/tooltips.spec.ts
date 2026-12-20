import { expect, test } from "@playwright/test";

test.describe("FR #20: fast, larger custom hover tooltips", () => {
  test("opens after ~150ms with Codex typography, box metrics, and inline <kbd> shortcut pill", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    // Workbench header button has title="Session overview (⌥O)".
    const overviewBtn = p.locator('button[title="Session overview (⌥O)"]');
    await expect(overviewBtn).toBeVisible();
    const box = await overviewBtn.boundingBox();
    expect(box).not.toBeNull();

    // Move mouse onto the button and measure elapsed time until tooltip appears.
    const start = Date.now();
    await p.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);

    // Should NOT appear immediately on cold hover (150ms delay).
    await p.waitForTimeout(50);
    await expect(p.locator("[data-pt-tooltip]")).toHaveCount(0);

    // Should appear shortly after ~150ms (far faster than native ~1000ms OS delay).
    const tooltip = p.locator("[data-pt-tooltip]");
    await expect(tooltip).toBeVisible({ timeout: 500 });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(120);
    expect(elapsed).toBeLessThan(600);

    await expect(tooltip).toHaveAttribute("role", "tooltip");
    await expect(tooltip.locator(".pt-tooltip-label")).toHaveText(
      "Session overview",
    );
    const kbd = tooltip.locator("kbd.pt-tooltip-kbd");
    await expect(kbd).toBeVisible();
    await expect(kbd).toHaveText("⌥O");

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
      };
    });
    expect(styles.fontSize).toBeGreaterThanOrEqual(12.5);
    expect(styles.paddingTop).toBe(5);
    expect(styles.paddingBottom).toBe(5);
    expect(styles.paddingLeft).toBe(12);
    expect(styles.paddingRight).toBe(12);
    expect(styles.maxWidth).toBe(320);
    expect(styles.pointerEvents).toBe("none");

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
    await expect(tooltip).toContainText("Hide sidebar");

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

    // Wait long enough for both FR #29 preview card (~350ms) and FR #20 tooltip (150ms).
    await expect(p.locator("[data-session-preview-card]")).toBeVisible({
      timeout: 1200,
    });
    await expect(p.locator("[data-pt-tooltip]")).toHaveCount(0);

    // Even hovering an action button with title inside .session should not double up.
    const archiveBtn = firstRow.locator("button.archive");
    if (await archiveBtn.isVisible()) {
      await archiveBtn.hover();
      await p.waitForTimeout(250);
      await expect(p.locator("[data-pt-tooltip]")).toHaveCount(0);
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

    const quickNavBtn = p.locator("[data-quick-nav]");
    await expect(quickNavBtn).toHaveAttribute("title", "Quick navigate");

    // Hover: native title is stashed and removed while custom tooltip is shown.
    await quickNavBtn.hover();
    await expect(p.locator("[data-pt-tooltip]")).toBeVisible({ timeout: 500 });
    await expect(quickNavBtn).not.toHaveAttribute("title", /.+/);
    await expect(quickNavBtn).toHaveAttribute(
      "data-pt-title-stash",
      "Quick navigate",
    );

    // Mouseleave: native title is restored cleanly and tooltip disappears.
    await p.mouse.move(640, 420);
    await expect(p.locator("[data-pt-tooltip]")).toHaveCount(0);
    await expect(quickNavBtn).toHaveAttribute("title", "Quick navigate");
    await expect(quickNavBtn).not.toHaveAttribute("data-pt-title-stash", /.+/);

    // Hover sidebar toggle and click: native title is restored and tooltip dismisses immediately.
    const toggleBtn = p.locator("[data-sidebar-toggle]");
    await toggleBtn.hover();
    await expect(p.locator("[data-pt-tooltip]")).toBeVisible({ timeout: 500 });
    await toggleBtn.click();
    await expect(p.locator("[data-pt-tooltip]")).toHaveCount(0);
    await expect(toggleBtn).toHaveAttribute("title", "Show sidebar");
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

    // 2. Top-right edge: [data-layout-cycle] should stay clamped <= vw - 8.
    const layoutBtn = p.locator("[data-layout-cycle]");
    await expect(layoutBtn).toBeVisible();
    await layoutBtn.hover();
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
    const footerBtn = p.locator('aside.sidebar .sidebar-footer button[title="Hosts"]');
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
});
